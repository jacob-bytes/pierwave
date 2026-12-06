#!/usr/bin/env node
/**
 * 探针页页头「点阵地球 + KPI 卡片」的浏览器验收：截图 + 运行时断言。
 * Browser acceptance for the probe-page globe stage: screenshots + assertions.
 *
 * 前置：`cd web && npm run build`（脚本自己起静态服务器，不需要主控 / 数据库）。
 * 用法：`node web/scripts/shots-globe-hero.mjs`
 *
 * 覆盖（中文）：
 * - 1440 / 390、亮 / 暗四套整页与页头截图；
 * - 页头与服务器列表共用 4 列栅格：KPI 卡片占 3 列、地球占最后 1 列并定尺
 *   240×240 居中（页头总高 =240，卡片拉伸到同高）；卡片向右多占 56px，
 *   与球区左缘重叠 40px
 *   （32–48 区间），右缘 = 第 3 张服务器卡右缘 + 56px；
 * - 卡片背景 0–58% 实色、78% 70%、92% 30%、100% 透明；边框由伪元素
 *   60%→100% 遮罩淡出；像素扫描证明右缘没有连续 1px 硬线、卡片—地球交界
 *   ±40px 内相邻列色差 ≤2；渐隐区大洲标签 / 流量文字对比度 ≥4.5:1；
 * - 地球独立成块（无卡片材质 / 边框 / 环），球下方只有一层淡落影；图例说明入口是「地区分布」第一行
 *   行末的 24px 圆形 `?` 按钮（不再压在地球上），悬停 / 键盘聚焦展开 tooltip；
 * - <lg 地球落到卡片下方，390 下 200px；4px 大洲堆叠条改用 --primary 品牌
 *   色阶（0.85→0.18，整条无红 / 橙），健康状态只留在图例小字与 tooltip；
 *   图例 tags（中性色块 + 名称 + 在线/总数，仅在有离线 / 降级时追加
 *   `N 离线` / `N 降级` 小字）在条上方、不按段宽对齐，已不再有状态圆点；
 *   tags 与段双向悬停联动；悬停展开国家明细（最多 8 行 + N）；
 * - 顶部状态行 = 定性标签（图标 + 一句话：部分节点异常 / 全部正常 / 全部离线）
 *   + 分色计数 `● 15 在线  ● 2 降级  ● 7 离线`（三项常驻，含 0）；
 *   没有胶囊外壳、分隔线、状态点，也没有在线占比比例条（DOM 断言其不存在）；
 *   数字与筛选 Tab 一致；三种定性 × 1440/390 × 亮暗各有截图；状态行静态，
 *   reduced-motion 下完全一致；最忙节点是 CpuIcon + 最高负载 + 名称 + (load)；
 * - 低可用率「N 台可用率偏低」是「24h 可用率」数字右侧的同行副标
 *   （11px muted + warning 点），不再作为标题行里的红色徽章；
 * - 球体：左上 35%/28% 径向渐变 + 双向内阴影 + 0 24px 40px -24px 落影 +
 *   左上高光椭圆；无 1px 均匀描边、点阵不套 mask；
 * - 陆地点阵 / 标记对比度实测（亮色中性点合成约 #8f9bad、alpha 0.25–0.7、
 *   自转 0.08 rad/s）；陆地点阵 1.5° 采样；
 * - 标记直径 14–18px、数字 11px、白底细边；含异常聚合红边、离线单点红实心，
 *   球缘标记按 cos 角缩小 / 变淡 / 压扁，外圈 0.15 底圈；三态各像素取样；
 * - 轴倾角 18°（reduced-motion 下拖到 -6° 等价旧版 12°，出前后对比图）；
 * - 可用率 98.96 / 94 / 89 三档色阶截图（98.96 不再是 amber）；
 * - 悬停 tooltip：国家名、总 / 在线 / 离线、一行状态文字、最多 3 个节点名，
 *   三档各一张截图；
 * - 空数据（series 全 null + 无 24h 桶）：四张图都画底部虚线基线，整卡只在
 *   第一张空图右下角写一次「数据收集中」；3 个大洲时段宽按 4 : 2 : 2；
 * - 全部离线整页：页头是唯一更新时间（DOM 文本只出现 1 次），hero 不再补
 *   「最近一次更新」；结论由定性标签「全部离线」+ 右侧「无在线节点」表达，
 *   1440 / 390 × 亮暗各有整页与视口截图；
 * - 地区分布行末提示的 tooltip 中英图例都出现、390 / 768 / 1024 / 1280 无横向溢出；
 * - 自转（1.5s 两次画布不同）、reduced-motion 静止（两次完全相同）、主题切换重绘。
 *
 * Coverage (English): 1440/390 light & dark page + hero shots; the shared 4-col
 * grid (KPI card 3 cols, globe the last col at a fixed 240×240 centred, hero
 * height 240, the card stretching to the same bottom edge) with the card
 * reaching 56px past the third server card and
 * overlapping the globe stage by 40px (32–48); a card surface that is solid to 58%, 70% card at 78%, 30% at 92%
 * and transparent at 100%, a pseudo-element border masked from 60%, pixel scans
 * proving no continuous 1px right edge and ≤2 adjacent-column delta within
 * ±40px of the card-globe seam, and ≥4.5:1 text contrast for the region labels /
 * traffic values in the fade;
 * no card material on the globe; the legend hint is a 24px "?" button at the end
 * of the region-distribution row (no longer over the globe) opening a tooltip on
 * hover / keyboard focus; <lg globe below the card (200px at 390); the 4px
 * continent stack (primary ramp + Other) with legend tags above it (neutral
 * swatch + name + online/total, plus an optional "N offline" / "N degraded"
 * note) and no status dots left in the legend, country detail on hover;
 * sphere shading verified from computed styles (radial gradient at 35%/28%,
 * inner shadows, 0 24px 40px -24px drop shadow, top-left sheen, no 1px rim, no
 * canvas mask); measured dot / marker contrast; 1.5° dot sampling; white-ring
 * markers 14–18px with 11px counts, red ring on abnormal aggregates, solid red
 * offline nodes, 0.15 halo and cos-based limb shrink / fade / squash; 18° axis
 * tilt with a reduced-motion 12° (pitch −6°) before shot;
 * availability tones 98.96 / 94 / 89 (98.96 stays foreground); hover tooltip
 * with country, totals and at most three node names (one shot per status); the status row is a static verdict label (icon +
 * one sentence) followed by the colour-coded counts, with no capsule shell,
 * separator, status dot or online-ratio bar (asserted absent from the DOM); the
 * low-availability note sits beside the uptime percentage on the same baseline
 * instead of being a badge in the status row; bilingual hint, no horizontal
 * overflow at 390/768/1024/1280; rotation, reduced-motion freeze and theme
 * redraw; an all-null series fixture (one empty hint at the bottom-right of the
 * first empty chart) and a three-continent fixture whose segments keep the
 * 4 : 2 : 2 node share at 390.
 *
 * 数据由 Playwright 拦截 `GET /api/v1/public/status` 返回，不启动后端、不写库。
 * 2026-12 修正版（Fibonacci / 蓝色三态标记 / 球高 85% / 42px 迷你图）见
 * `shots-globe-refine.mjs`；本脚本保留上一版几何契约，作为历史证据。
 */
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";
import en from "../src/i18n/en.ts";
import zh from "../src/i18n/zh-CN.ts";
import { countryDisplayName } from "../src/lib/country.ts";
import { formatClockTime } from "../src/lib/time.ts";
import {
  GLOBE_FOCUS_DIM_ALPHA,
  GLOBE_FOCUS_MS,
  GLOBE_TILT_DEG,
  globeCountryCentroid,
  globeCountryNodes,
  globeDiscOffset,
  globeFacingLongitude,
  globeNodeMarkerRadius,
  globeSummaryCountry,
  projectGlobePoint,
} from "../src/lib/globeProjection.ts";
import {
  REGION_SEGMENT_GAP,
  REGION_SEGMENT_HEIGHT,
  REGION_SEGMENT_RAMP,
  continentGroups,
  continentFocusTarget,
  regionSegments,
} from "../src/lib/statusRegions.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const ROOT = resolve(WEB, "..");
const BUILD_DIST = resolve(WEB, "dist");
let DIST = BUILD_DIST;
const OUT = resolve(WEB, "screenshots/globe-hero");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

// 每次整目录重生成：旧版「卡片内地球」的截图不能和这一版混在一起。
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

/** Playwright 不在 web 的依赖里；与其它截图脚本相同的候选顺序。 */
async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) {
    candidates.push(process.env.PLAYWRIGHT_MODULE);
  }
  const npxRoot = resolve(ROOT, ".npm-cache", "_npx");
  if (existsSync(npxRoot)) {
    for (const entry of readdirSync(npxRoot)) {
      candidates.push(
        resolve(npxRoot, entry, "node_modules", "playwright", "index.mjs"),
      );
    }
  }
  candidates.push("playwright");
  for (const candidate of candidates) {
    try {
      if (candidate !== "playwright" && !existsSync(candidate)) continue;
      return await import(
        candidate === "playwright" ? "playwright" : pathToFileURL(candidate).href
      );
    } catch {
      // 继续尝试下一个候选路径。
    }
  }
  throw new Error("Playwright not found; set PLAYWRIGHT_MODULE or run npx playwright");
}

const { chromium } = await loadPlaywright();

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/**
 * 节点分布：
 * - JP 4 台全部在线 → 绿色，节点最多 → 静止版面向日本；
 * - CN 3 台 1 离线 → 橙色（部分离线）；
 * - KR 2 台全部离线 → 红色；
 * - SG / AU / HK 全在线（绿色），IN 全离线（红色，1 台 → 最小节点）；
 * - 其余国家在地球背面，用来验证「只给正面节点画点」。
 *
 * JP / CN / KR 都在东半球，静止版面向日本时三点同时可见，方便像素取样。
 */
const COUNTRY_PLAN = [
  { code: "JP", names: ["东京-01", "东京-02", "大阪-01", "名古屋-01"], offline: 0 },
  { code: "CN", names: ["上海-01", "北京-01", "广州-01"], offline: 1 },
  { code: "KR", names: ["首尔-01", "釜山-01"], offline: 2 },
  { code: "SG", names: ["新加坡-01", "新加坡-02"], offline: 0 },
  { code: "IN", names: ["孟买-01"], offline: 1 },
  { code: "AU", names: ["悉尼-01"], offline: 0 },
  { code: "HK", names: ["香港-01"], offline: 0 },
  { code: "US", names: ["美西-01", "美东-01"], offline: 1 },
  { code: "DE", names: ["法兰克福-01", "柏林-01"], offline: 0 },
  { code: "GB", names: ["伦敦-01"], offline: 0 },
  { code: "FR", names: ["巴黎-01"], offline: 0 },
  { code: "BR", names: ["圣保罗-01"], offline: 1 },
  { code: "CA", names: ["多伦多-01"], offline: 0 },
];

const NOW = Math.floor(Date.now() / 1000);
const HOUR = 3600;
const END = Math.floor(NOW / HOUR) * HOUR;

/**
 * 两台「心跳在线、Xray 停了」的异常节点：顶部状态行必须是
 * `部分节点异常` + `15 在线 · 2 降级 · 7 离线`，三个数字与筛选 Tab 完全一致。
 */
const ABNORMAL_NAMES = new Set(["北京-01", "悉尼-01"]);

function buildServers() {
  const servers = [];
  let index = 0;
  for (const plan of COUNTRY_PLAN) {
    plan.names.forEach((name, position) => {
      index += 1;
      const online = position >= plan.offline;
      const buckets = Array.from({ length: 24 }, (_, hour) => ({
        ts: END - (23 - hour) * HOUR,
        online_ratio:
          hour === 7 && plan.code === "SG" ? 0.4 : 0.97 + (hour % 3) * 0.01,
      }));
      servers.push({
        id: `srv-${String(index).padStart(2, "0")}`,
        name,
        online,
        xray_running: online ? !ABNORMAL_NAMES.has(name) : false,
        load1: Number((0.35 + index * 0.07).toFixed(2)),
        mem_used: 2_400_000_000 + index * 12_000_000,
        mem_total: 8_000_000_000,
        disk_used: 41_000_000_000 + index * 120_000_000,
        disk_total: 120_000_000_000,
        uptime_secs: 864_000 + index * 3_600,
        last_seen: NOW - (online ? 12 : 620),
        net_rx_bps: online ? 320_000 + index * 24_000 : null,
        net_tx_bps: online ? 96_000 + index * 7_000 : null,
        net_rx_bytes: 8_400_000_000 + index * 90_000_000,
        net_tx_bytes: 2_100_000_000 + index * 22_000_000,
        latency_ms: online ? 34 + index : null,
        country_code: plan.code,
        os_name: "Debian GNU/Linux",
        os_version: "13",
        virt: "kvm",
        arch: "x86_64",
        uptime_24h: 0.998,
        uptime_7d: 0.996,
        buckets_24h: buckets,
        outage_minutes_24h: 0,
        first_seen_at: NOW - 86400 * 90,
        inbound_count: 3,
        buckets_7d: Array.from({ length: 7 }, (_, day) => ({
          day: "2026-11-22",
          online_ratio: 0.99,
          samples: 1440,
        })),
        group_name: plan.code === "JP" ? "日本" : plan.code === "US" ? "北美" : "其它",
        billing_hidden: true,
      });
    });
  }
  // 两个没有国家代码的节点：地球不落点，但堆叠条必须把它们归到「其他」，
  // 在「其他」段的悬停明细里显示为「未分组」一行。
  for (const [name, online] of [
    ["未分组-01", true],
    ["未分组-02", false],
  ]) {
    index += 1;
    servers.push({
      id: `srv-${String(index).padStart(2, "0")}`,
      name,
      online,
      xray_running: online,
      load1: Number((0.35 + index * 0.07).toFixed(2)),
      mem_used: 2_400_000_000 + index * 12_000_000,
      mem_total: 8_000_000_000,
      disk_used: 41_000_000_000 + index * 120_000_000,
      disk_total: 120_000_000_000,
      uptime_secs: 864_000 + index * 3_600,
      last_seen: NOW - (online ? 12 : 620),
      net_rx_bps: online ? 320_000 + index * 24_000 : null,
      net_tx_bps: online ? 96_000 + index * 7_000 : null,
      net_rx_bytes: 8_400_000_000 + index * 90_000_000,
      net_tx_bytes: 2_100_000_000 + index * 22_000_000,
      latency_ms: online ? 34 + index : null,
      country_code: null,
      os_name: "Debian GNU/Linux",
      os_version: "13",
      virt: "kvm",
      arch: "x86_64",
      uptime_24h: 0.998,
      uptime_7d: 0.996,
      buckets_24h: Array.from({ length: 24 }, (_, hour) => ({
        ts: END - (23 - hour) * HOUR,
        online_ratio: 0.97 + (hour % 3) * 0.01,
      })),
      outage_minutes_24h: 0,
      first_seen_at: NOW - 86400 * 90,
      inbound_count: 3,
      buckets_7d: Array.from({ length: 7 }, (_, day) => ({
        day: "2026-11-22",
        online_ratio: 0.99,
        samples: 1440,
      })),
      group_name: "其它",
      billing_hidden: true,
    });
  }
  return servers;
}

const SERVERS = buildServers();
const NODES = globeCountryNodes(SERVERS);
const GROUPS = continentGroups(SERVERS);
const SEGMENTS = regionSegments(GROUPS);
const FACING_DEG = globeFacingLongitude(NODES);
const SUMMARY = globeSummaryCountry(NODES);
const STATUS_COUNTS = NODES.reduce(
  (counts, node) => {
    counts[node.status] += 1;
    return counts;
  },
  { online: 0, partial: 0, offline: 0 },
);

const SERIES = {
  window_secs: 3600,
  step_secs: 300,
  t: Array.from({ length: 12 }, (_, index) => END - (11 - index) * 300),
  rate_rx_bps: Array.from({ length: 12 }, (_, index) =>
    index === 9 ? null : 10_800_000 + Math.sin(index) * 900_000,
  ),
  rate_tx_bps: Array.from({ length: 12 }, (_, index) =>
    3_100_000 + Math.cos(index) * 280_000,
  ),
  latency_ms: Array.from({ length: 12 }, (_, index) =>
    Math.round(42 + Math.sin(index / 2) * 6),
  ),
};

const PUBLIC_STATUS = {
  panel_name: "PierWave Status",
  generated_at: NOW,
  billing_hidden: true,
  summary: {
    servers_total: SERVERS.length,
    servers_online: SERVERS.filter((server) => server.online).length,
    nodes_total: SERVERS.length,
    traffic_today: 418_000_000_000,
    traffic_month: 9_640_000_000_000,
  },
  servers: SERVERS,
  series: SERIES,
};

/**
 * 全部在线 + 高可用率：定性结论是「全部正常」，状态点 success 且**静止**。
 * 默认 fixture 含异常 / 离线节点，定性「部分节点异常」，只有它挂
 * `.status-breathe`（2s、opacity 1→0.55）。
 */
const CALM_STATUS = {
  ...PUBLIC_STATUS,
  summary: {
    ...PUBLIC_STATUS.summary,
    servers_online: SERVERS.length,
  },
  servers: SERVERS.map((server) => ({
    ...server,
    online: true,
    xray_running: true,
  })),
};

/** 全部离线：定性「全部离线」，destructive 点且静止。 */
const ALL_OFFLINE_STATUS = {
  ...PUBLIC_STATUS,
  summary: {
    ...PUBLIC_STATUS.summary,
    servers_online: 0,
  },
  servers: SERVERS.map((server) => ({
    ...server,
    online: false,
    xray_running: false,
  })),
};

/**
 * 5 台可用率偏低：前 5 台（JP 4 + 上海-01）的 24h 可用率压到 90%，仍保持
 * 默认的 15 在线 / 2 降级 / 7 离线，专门验右侧「5 台可用率偏低」徽章。
 */
const LOW_AVAILABILITY_STATUS = {
  ...PUBLIC_STATUS,
  servers: SERVERS.map((server, index) =>
    index < 5 ? { ...server, uptime_24h: 0.9 } : server,
  ),
};

/**
 * 三档可用率：98.96%（轻微异常，仍是前景色）/ 94%（warning）/
 * 89%（destructive）。卡片读的是 `uptime_7d`，用它来验色阶。
 */
const AVAILABILITY_TONE_VALUES = [0.9896, 0.94, 0.89];
const AVAILABILITY_TONE_STATUS = {
  ...PUBLIC_STATUS,
  servers: SERVERS.map((server, index) => {
    if (index >= AVAILABILITY_TONE_VALUES.length) return server;
    const ratio = AVAILABILITY_TONE_VALUES[index];
    return { ...server, uptime_7d: ratio, uptime_24h: ratio };
  }),
};

/**
 * 空数据：`series` 三条数组全 null、所有机器都没有 24h 采样桶。
 *
 * 四张迷你图必须同时进空态；卡片里「数据收集中」只允许出现一次。
 */
const EMPTY_SERIES = {
  window_secs: 3600,
  step_secs: 300,
  t: SERIES.t,
  rate_rx_bps: SERIES.t.map(() => null),
  rate_tx_bps: SERIES.t.map(() => null),
  latency_ms: SERIES.t.map(() => null),
};
const EMPTY_STATUS = {
  ...PUBLIC_STATUS,
  summary: {
    ...PUBLIC_STATUS.summary,
    traffic_today: null,
    traffic_month: null,
  },
  servers: SERVERS.map((server) => ({
    ...server,
    buckets_24h: [],
    buckets_7d: [],
    uptime_24h: null,
    uptime_7d: null,
    net_rx_bps: null,
    net_tx_bps: null,
    latency_ms: null,
  })),
  series: EMPTY_SERIES,
};

/** 只有三个大洲（亚洲 / 欧洲 / 北美洲）：段宽按 4 : 2 : 2 切分。 */
const THREE_SERVERS = SERVERS.filter((server) =>
  ["JP", "DE", "US"].includes(server.country_code ?? ""),
);
const THREE_STATUS = {
  ...PUBLIC_STATUS,
  summary: {
    ...PUBLIC_STATUS.summary,
    servers_total: THREE_SERVERS.length,
    servers_online: THREE_SERVERS.filter((server) => server.online).length,
    nodes_total: THREE_SERVERS.length,
  },
  servers: THREE_SERVERS,
};
const THREE_NODES = globeCountryNodes(THREE_SERVERS);
const THREE_GROUPS = continentGroups(THREE_SERVERS);
const THREE_SEGMENTS = regionSegments(THREE_GROUPS);

/** 12 个亚洲国家：验证 tooltip「最多 8 行 + N」。 */
const MANY_CODES = [
  "JP", "CN", "KR", "SG", "IN", "HK", "BD", "TH", "VN", "MY", "ID", "PH",
];
const MANY_SERVERS = MANY_CODES.map((code, index) => ({
  ...SERVERS[0],
  id: `many-${String(index + 1).padStart(2, "0")}`,
  name: `${code}-01`,
  country_code: code,
  online: index % 4 !== 3,
}));
const MANY_NODES = globeCountryNodes(MANY_SERVERS);
const MANY_GROUPS = continentGroups(MANY_SERVERS);
const MANY_SEGMENTS = regionSegments(MANY_GROUPS);
const MANY_STATUS = {
  ...PUBLIC_STATUS,
  summary: {
    ...PUBLIC_STATUS.summary,
    servers_total: MANY_SERVERS.length,
    servers_online: MANY_SERVERS.filter((server) => server.online).length,
    nodes_total: MANY_SERVERS.length,
  },
  servers: MANY_SERVERS,
};

const HINT_ZH = zh.publicStatus.hero.globeHint;
const HINT_EN = en.publicStatus.hero.globeHint;
const HINT_ARIA_ZH = zh.publicStatus.hero.globeHintAria;
const HINT_ARIA_EN = en.publicStatus.hero.globeHintAria;
const HERO_ARIA_ZH = zh.publicStatus.hero.aria;
const LEGEND_ZH = {
  online: zh.publicStatus.hero.globeLegendOnline,
  partial: zh.publicStatus.hero.globeLegendPartial,
  offline: zh.publicStatus.hero.globeLegendOffline,
};
const LEGEND_EN = {
  online: en.publicStatus.hero.globeLegendOnline,
  partial: en.publicStatus.hero.globeLegendPartial,
  offline: en.publicStatus.hero.globeLegendOffline,
};
/** 宽屏地球定尺 240×240（最后一列 300–340px 内水平居中）。 */
const GLOBE_1440 = 240;
/** <sm（390）地球 200px；卡片在上一行，保持自然高度。 */
const GLOBE_NARROW = 200;
/** ≥lg 页头高度：地球 240 撑起行高，卡片拉伸到同一底边。 */
const HERO_MAX_HEIGHT = 240;
/**
 * 地区分布行末的 `?`：24px 圆形 ghost 按钮（重做后从球右下角搬到这一行）。
 * 不遮挡地球点阵，也不再需要和球框算间距。
 */
const HINT_SIZE = 24;
/** 卡片 `lg:-mr-14` 向右多占的宽度（56px）。 */
const CARD_EXTEND_PX = 56;
/** 56px 右伸 − 16px 栅格 gap = 与地球重叠的 40px（要求 32–48px）。 */
const CARD_OVERLAP_PX = 40;
/** 卡片底边到工具栏的固定间距（Status.tsx 的 `mt-4`）。 */
const TOOLBAR_GAP = 16;
/** 卡片底边 / 地球底边 / 页头底边的比较容差（≤1px）。 */
const BOTTOM_TOLERANCE = 1;

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

async function handleApi(route, status = PUBLIC_STATUS) {
  const url = new URL(route.request().url());
  if (url.pathname === "/api/v1/public/status") {
    return json(route, status);
  }
  return json(route, { error: "not found", code: "not_found" }, 404);
}

/**
 * 复制一份 `dist` 快照再起静态服务器：并行 lane rebuild 时不会拿到半截资源。
 */
async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-globe-hero-"));
    try {
      cpSync(BUILD_DIST, directory, { recursive: true });
      const html = readFileSync(resolve(directory, "index.html"), "utf8");
      const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
        .map((match) => match[1])
        .filter((url) => url.startsWith("/assets/"))
        .map((url) => resolve(directory, url.slice(1)));
      if (assets.length > 0 && assets.every((file) => existsSync(file))) {
        return directory;
      }
    } catch {
      // build 正在写 dist；等下一轮再试。
    }
    rmSync(directory, { recursive: true, force: true });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error("web/dist looks incomplete; run npm run build first");
}

function startStaticServer() {
  const prefix = DIST.endsWith(sep) ? DIST : `${DIST}${sep}`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    let file = resolve(DIST, relative || "index.html");
    if (file !== DIST && !file.startsWith(prefix)) {
      response.writeHead(403);
      response.end("forbidden");
      return;
    }
    try {
      const info = await stat(file);
      if (info.isDirectory()) file = resolve(file, "index.html");
      const body = await readFile(file);
      response.writeHead(200, {
        "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
        "Cache-Control": "no-store",
      });
      response.end(body);
    } catch {
      try {
        const body = await readFile(resolve(DIST, "index.html"));
        response.writeHead(200, { "Content-Type": TYPES[".html"] });
        response.end(body);
      } catch {
        response.writeHead(404);
        response.end("not found");
      }
    }
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      resolvePromise({ server, port: server.address().port });
    });
  });
}

const report = {
  generatedAt: new Date().toISOString(),
  layout: {
    wide: "same 4-col grid as the server list: [ KPI card 3 cols ] [ globe 1 col ]",
    narrow: "<lg: KPI card / globe below in the last column (200px at 390, 240px from sm)",
    globeDiameterWide: GLOBE_1440,
    cardRightAlignsThirdServerCard: false,
    cardFade:
      "card surface fades right: full to 58%, 70% at 78%, 30% at 92%, transparent at 100%; 1px border masked 60%→100%",
    cardGlobeOverlap: `${CARD_OVERLAP_PX}px (card lg:-mr-14 = ${CARD_EXTEND_PX}px > 16px grid gap)`,
    legend:
      "24px '?' at the end of the region-distribution row (no longer over the globe): hover/focus tooltip, no standing caption",
    regionBar:
      "stacked 4px bar, width = node share, neutral --primary ramp 0.85→0.18 (no red/orange); health stays on the legend swatch notes and tooltip; one label above each segment, country detail on hover/focus",
    statusRow:
      "static verdict label (icon + one sentence) then online/degraded/offline counts; no capsule shell, separator, status dot or online-ratio bar",
    lowAvailability:
      "11px muted note beside the uptime percentage on the same baseline (warning dot), not a badge in the status row",
    kpiDividers:
      "≥md: 3 × 1px border/60 pseudo-element vertical lines between the four KPI columns (hidden when stacked at 390), confined to the stats row",
  },
  fixture: {
    servers: SERVERS.length,
    countries: NODES.length,
    facingLongitude: Math.round(FACING_DEG * 100) / 100,
    summary: SUMMARY?.country ?? null,
    statusCounts: STATUS_COUNTS,
  },
  shots: [],
  checks: [],
  metrics: {},
  errors: [],
};

function check(name, condition, detail) {
  try {
    assert.ok(condition, detail);
    report.checks.push({ name, ok: true, detail: detail ?? null });
  } catch (error) {
    report.checks.push({ name, ok: false, detail: `${error.message}` });
    report.errors.push(`${name}: ${error.message}`);
  }
}

/* ------------------------------------------------------------------ *
 * 卡片渐隐的像素验收 / Pixel checks for the hero card dissolve
 *
 * `hero-card` 的右端必须和地球接上、不能留下 1px 硬线。CSS 里已经用了
 * 水平渐变 + 伪元素描边遮罩，这里再从渲染像素上验证一次：
 * - 卡片 0–58% 与 `--card` 实色逐像素一致，100% 只剩页面底色；
 * - 右缘一列与其外侧的色差不超过抗锯齿噪声，且不存在连续的「1px 边线」；
 * - 交界（card.right）±40px 内相邻列色差 ≤2：渐隐面本身不能有任何可见分界；
 * - 渐隐区里的大洲标签 / 流量数值用真实渲染底色算 WCAG 对比度（≥4.5:1）。
 *
 * 取样时把地球与文字临时隐藏（`visibility` / `color: transparent`），这样量到
 * 的就是卡片自身与文字的真实底色；量完恢复，后续截图不受影响。
 * ------------------------------------------------------------------ */

/** 最小 PNG 解码器：Playwright 截图是 8-bit RGB / RGBA、非隔行。 */
function decodePng(buffer) {
  assert.equal(buffer.readUInt32BE(0), 0x89504e47, "screenshot is not a PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const chunks = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      assert.equal(data[12], 0, "interlaced PNG is not supported");
    } else if (type === "IDAT") {
      chunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += length + 12;
  }
  assert.equal(bitDepth, 8, `unsupported PNG bit depth ${bitDepth}`);
  assert.ok(
    colorType === 6 || colorType === 2,
    `unsupported PNG color type ${colorType}`,
  );
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(chunks));
  const pixels = Buffer.alloc(width * height * 4);
  let previous = Buffer.alloc(stride);
  let cursor = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[cursor];
    cursor += 1;
    const line = Buffer.from(raw.subarray(cursor, cursor + stride));
    cursor += stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? line[x - channels] : 0;
      const up = previous[x];
      const upLeft = x >= channels ? previous[x - channels] : 0;
      const value = line[x];
      if (filter === 1) line[x] = (value + left) & 0xff;
      else if (filter === 2) line[x] = (value + up) & 0xff;
      else if (filter === 3) line[x] = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const pa = Math.abs(estimate - left);
        const pb = Math.abs(estimate - up);
        const pc = Math.abs(estimate - upLeft);
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        line[x] = (value + predictor) & 0xff;
      } else if (filter !== 0) {
        throw new Error(`unsupported PNG filter ${filter}`);
      }
    }
    for (let x = 0; x < width; x += 1) {
      const source = x * channels;
      const target = (y * width + x) * 4;
      pixels[target] = line[source];
      pixels[target + 1] = line[source + 1];
      pixels[target + 2] = line[source + 2];
      pixels[target + 3] = channels === 4 ? line[source + 3] : 255;
    }
    previous = line;
  }
  return { width, height, data: pixels };
}

function samplePixel(image, x, y) {
  const px = Math.max(0, Math.min(image.width - 1, Math.round(x)));
  const py = Math.max(0, Math.min(image.height - 1, Math.round(y)));
  const index = (py * image.width + px) * 4;
  return [image.data[index], image.data[index + 1], image.data[index + 2]];
}

function channelDelta(a, b) {
  return Math.max(
    Math.abs(a[0] - b[0]),
    Math.abs(a[1] - b[1]),
    Math.abs(a[2] - b[2]),
  );
}

function relativeLuminance([r, g, b]) {
  const channel = (value) => {
    const normalized = value / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a, b) {
  const high = Math.max(relativeLuminance(a), relativeLuminance(b));
  const low = Math.min(relativeLuminance(a), relativeLuminance(b));
  return (high + 0.05) / (low + 0.05);
}

/** 矩形内每个像素都当作一次文字背景，取最低对比度。 */
function worstContrast(image, rect, color) {
  const left = Math.max(0, Math.ceil(rect.left));
  const top = Math.max(0, Math.ceil(rect.top));
  const right = Math.min(image.width - 1, Math.floor(rect.right));
  const bottom = Math.min(image.height - 1, Math.floor(rect.bottom));
  let worst = Number.POSITIVE_INFINITY;
  let at = null;
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      const pixel = samplePixel(image, x, y);
      const ratio = contrastRatio(color, pixel);
      if (ratio < worst) {
        worst = ratio;
        at = { x, y, pixel };
      }
    }
  }
  return {
    ratio: Number(worst.toFixed(2)),
    at,
  };
}

/** `box-shadow` 里不能有非零长度（`ring-0` 仍会序列化成 0px 阴影）。 */
function shadowIsZero(boxShadow) {
  const lengths = [...(boxShadow ?? "").matchAll(/-?\d+(?:\.\d+)?px/g)].map(
    (match) => Number.parseFloat(match[0]),
  );
  return lengths.length > 0 && lengths.every((value) => Math.abs(value) < 0.01);
}

/**
 * 卡片右缘 1px 硬线扫描。
 *
 * `cardRight` 是截图里卡片最右侧仍属于卡片的那一列；`cardRight + 1` 是页面底色。
 * 真实的 1px 边框会让 last-inside 列相对两侧出现一个孤立尖峰；渐变淡出的卡尾
 * 只会随行平滑变化（相邻色的差 ≤1–2）。
 */
function scanRightEdge(image, cardRight, top, bottom) {
  const edgeDeltas = [];
  let longestRun = 0;
  let run = 0;
  for (let y = top; y <= bottom; y += 1) {
    const inside = samplePixel(image, cardRight, y);
    const outside = samplePixel(image, cardRight + 1, y);
    const gradient = channelDelta(
      samplePixel(image, cardRight - 4, y),
      samplePixel(image, cardRight - 7, y),
    );
    const edgeDelta = channelDelta(inside, outside);
    edgeDeltas.push(edgeDelta);
    const lineLike = edgeDelta >= 4 && edgeDelta >= gradient + 3;
    run = lineLike ? run + 1 : 0;
    longestRun = Math.max(longestRun, run);
  }
  const sorted = [...edgeDeltas].sort((a, b) => a - b);
  return {
    rows: edgeDeltas.length,
    maxEdgeDelta: Math.max(...edgeDeltas),
    p99: sorted[Math.floor(sorted.length * 0.99)] ?? 0,
    longestRun,
  };
}

/**
 * 卡片—地球交界（`card.right`）±40px 的相邻列色差扫描。
 *
 * 量之前地球与卡片文字都已隐藏：交界处只剩「卡片渐隐面 → 页面底色」，
 * 任何可见分界都会表现为某一列相对左右邻居的孤立突变。取 ±40px 内所有
 * 相邻列对的最大通道差，要求 ≤2（即肉眼不可分）。
 */
function scanSeam(image, seamX, top, bottom) {
  const left = Math.max(1, seamX - 40);
  const right = Math.min(image.width - 2, seamX + 40);
  let maxDelta = 0;
  let at = null;
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      const delta = channelDelta(
        samplePixel(image, x, y),
        samplePixel(image, x + 1, y),
      );
      if (delta > maxDelta) {
        maxDelta = delta;
        at = { x, y };
      }
    }
  }
  return { from: left, to: right, maxDelta, at };
}

/**
 * 渐隐区的像素验收。
 *
 * 返回读数写进 `report.metrics[label-fade]`，断言进 `report.checks`。
 */
async function checkFade(page, label, width) {
  const metrics = await measure(page);
  const targets = await page.evaluate(() => {
    const colorToRgb = (css) => {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      context.fillStyle = css;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return [r, g, b];
    };
    const resolveVar = (name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      probe.style.position = "absolute";
      probe.style.pointerEvents = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return colorToRgb(color);
    };
    const rect = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      };
    };
    const textColor = (element) =>
      element ? colorToRgb(getComputedStyle(element).color) : null;
    const card = document.querySelector("[data-hero-card]");
    const labels = [...document.querySelectorAll("[data-region-label]")].map(
      (element) => {
        // 状态圆点在标签容器左端，不能把它当成文字底色；只量文字容器的矩形。
        const textElement = element.querySelector("[data-region-label-text]");
        return {
          text: (element.textContent ?? "").trim(),
          rect: rect(element),
          textRect: textElement ? rect(textElement) : null,
          color: textColor(textElement ?? element),
        };
      },
    );
    const traffic = document.querySelector(
      '[data-slot="hero-kpi-column"][data-kpi="traffic"] [data-slot="hero-kpi-fixed"]',
    );
    const trafficParts = traffic
      ? [
          ['value', '[data-slot="hero-kpi-value"]'],
          ['unit', '[data-slot="hero-kpi-unit"]'],
          ['total', '[data-slot="hero-kpi-subvalue"]'],
          ['delta', '[data-slot="hero-traffic-delta"]'],
        ]
          .map(([name, selector]) => {
            const element = traffic.querySelector(selector);
            return element
              ? {
                  name,
                  text: (element.textContent ?? "").trim(),
                  color: textColor(element),
                }
              : null;
          })
          .filter(Boolean)
      : [];
    return {
      card: rect(card),
      cardColor: resolveVar("--card"),
      pageColor: resolveVar("--background"),
      labels,
      chipRow: rect(
        document.querySelector('[data-slot="hero-region-distribution"]'),
      ),
      traffic: {
        rect: rect(traffic),
        parts: trafficParts,
      },
    };
  });

  const surface = metrics.cardSurface;
  const masked = `${metrics.cardBorder?.maskImage ?? ""} ${
    metrics.cardBorder?.webkitMaskImage ?? ""
  }`;
  check(
    `${label}: 卡片背景为水平渐隐（0–58% 实色，78% 70%，92% 30%，100% 透明）`,
    surface !== null &&
      surface.backgroundColor === "rgba(0, 0, 0, 0)" &&
      /^linear-gradient\(90deg/.test(surface.backgroundImage) &&
      surface.backgroundImage.includes("58%") &&
      surface.backgroundImage.includes("78%") &&
      surface.backgroundImage.includes("92%") &&
      /rgba\(0, 0, 0, 0\) 100%\)$/.test(surface.backgroundImage),
    JSON.stringify(surface),
  );
  check(
    `${label}: 卡片不再有非零落影（右端不留暗边）`,
    surface !== null && shadowIsZero(surface.boxShadow),
    String(surface?.boxShadow),
  );
  check(
    `${label}: 边框由伪元素描边 + 右端 60% → 100% 遮罩淡出`,
    metrics.cardBorder !== null &&
      metrics.cardBorder.borderRightWidth === "1px" &&
      /linear-gradient\(90deg/.test(masked) &&
      masked.includes("60%") &&
      /rgba\(0, 0, 0, 0\)|transparent/.test(masked),
    JSON.stringify(metrics.cardBorder),
  );

  // 量背景前先把地球与文字藏起来：得到的才是卡片本身 / 文字的真实底色。
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(() => {
    const headlineRow = document.querySelector(
      '[data-slot="hero-headline-row"]',
    );
    const stage = document.querySelector('[data-slot="hero-globe-stage"]');
    if (stage instanceof HTMLElement) stage.style.visibility = "hidden";
  });
  const hiddenText = await page.addStyleTag({
    content:
      '[data-hero-card] * { color: transparent !important; -webkit-text-fill-color: transparent !important; }',
  });
  try {
    const card = targets.card;
    const clip = {
      x: Math.max(0, Math.round(card.left) - 2),
      y: Math.max(0, Math.round(card.top)),
      width: Math.round(card.width) + 4,
      height: Math.round(card.height),
    };
    // 整页 clip 用来扫描右缘外侧；卡片元素截图用来量背景与文字底色。
    const clipImage = decodePng(
      await page.screenshot({ clip, animations: "disabled" }),
    );
    const cardImage = decodePng(
      await page
        .locator("[data-hero-card]")
        .screenshot({ animations: "disabled" }),
    );
    // 0–58% 是实色区；0.57 留 1% 余量避开最后一档的边界像素。
    const rowY = 8;
    const fractions = [0.05, 0.3, 0.5, 0.57];
    const solidSamples = fractions.map((fraction) =>
      samplePixel(cardImage, cardImage.width * fraction, rowY),
    );
    check(
      `${label}: 卡片背景 0–58% 不透明（与 --card 逐像素一致）`,
      solidSamples.every(
        (pixel) => channelDelta(pixel, targets.cardColor) <= 2,
      ),
      JSON.stringify({
        samples: solidSamples,
        cardColor: targets.cardColor,
        fractions,
      }),
    );
    const tail = samplePixel(cardImage, cardImage.width - 1, rowY);
    // 渐隐曲线剖面：同一条横线上取几档宽度，读「卡片材质还剩多少」。
    const fadeFractions = [0.5, 0.58, 0.68, 0.78, 0.88, 0.98];
    const fadeProfile = fadeFractions.map((fraction) => ({
      fraction,
      pixel: samplePixel(cardImage, cardImage.width * fraction, rowY),
    }));
    check(
      `${label}: 卡片背景 100% 透明（只剩页面底色）`,
      channelDelta(tail, targets.pageColor) <= 2,
      JSON.stringify({ tail, pageColor: targets.pageColor }),
    );

    const edge = scanRightEdge(
      clipImage,
      Math.round(card.left) - clip.x + Math.round(card.width) - 1,
      20,
      clipImage.height - 20,
    );
    check(
      `${label}: 卡片右缘无连续 1px 硬线（最长 ${edge.longestRun}px / 最大相邻差 ${edge.maxEdgeDelta}）`,
      edge.longestRun <= 2 && edge.maxEdgeDelta <= 3,
      JSON.stringify(edge),
    );

    // 交界 = 卡片右缘：只在 ≥lg（卡片压住地球左缘 40px）时存在。
    // 地球与卡片文字已隐藏，这里量的是「卡片渐隐面 → 页面底色」本身。
    let seam = null;
    if (width >= 1024) {
      const seamX =
        Math.round(card.left) - clip.x + Math.round(card.width) - 1;
      seam = scanSeam(clipImage, seamX, 20, clipImage.height - 20);
      check(
        `${label}: 卡片—地球交界 ±40px 内相邻列色差 ≤2（最大 ${seam.maxDelta}）`,
        seam.maxDelta <= 2,
        JSON.stringify({ ...seam, seamX }),
      );
      // 交界剖面：从卡片内部到地球左缘，卡片材质必须一路变淡、没有回跳。
      const profileRow = Math.round(card.top) - clip.y + rowY;
      const profileOffsets = [-80, -60, -40, -20, 0, 20];
      seam = {
        ...seam,
        seamX,
        profile: profileOffsets.map((offset) => ({
          offset,
          pixel: samplePixel(clipImage, seamX + offset, profileRow),
        })),
      };
    }

    // 渐隐区文字：把文字透明后，矩形内每个像素都是真实底色。
    // 大洲标签是 11px 文字，横向内缩 1px 即可；文字色即实际渲染色。
    const localRect = (rect, insetX, insetY) => ({
      left: rect.left - card.left + insetX,
      top: rect.top - card.top + insetY,
      right: rect.right - card.left - insetX,
      bottom: rect.bottom - card.top - insetY,
    });
    const labelReadings = targets.labels
      .filter((item) => item.textRect !== null && item.text.length > 0)
      .map((item) => {
        const sample = worstContrast(
          cardImage,
          localRect(item.textRect, 1, 1),
          item.color,
        );
        return {
          text: item.text,
          color: item.color,
          ratio: sample.ratio,
          at: sample.at,
        };
      });
    check(
      `${label}: 渐隐区大洲标签文字对比度 ≥4.5:1`,
      labelReadings.length > 0 &&
        labelReadings.every((item) => item.ratio >= 4.5),
      JSON.stringify(labelReadings),
    );

    const trafficReadings = targets.traffic.parts.map((part) => {
      const sample = worstContrast(
        cardImage,
        localRect(targets.traffic.rect, 1, 1),
        part.color,
      );
      return {
        name: part.name,
        text: part.text,
        color: part.color,
        ratio: sample.ratio,
        at: sample.at,
      };
    });
    check(
      `${label}: 渐隐区流量数值 / 单位 / 副行 / delta 对比度 ≥4.5:1`,
      trafficReadings.length > 0 &&
        trafficReadings.every((part) => part.ratio >= 4.5),
      JSON.stringify(trafficReadings),
    );

    if (width >= 1024) {
      const fadeStart = targets.card.left + targets.card.width * 0.58;
      check(
        `${label}: 流量数值落在 58% 后的渐隐区（左缘 ${targets.traffic.rect?.left?.toFixed(1)} ≥ ${fadeStart.toFixed(1)}）`,
        targets.traffic.rect !== null &&
          targets.traffic.rect.left >= fadeStart - 1,
        JSON.stringify({
          trafficLeft: targets.traffic.rect?.left,
          fadeStart,
        }),
      );
      check(
        `${label}: 大洲堆叠条延伸到渐隐区（右缘 ${targets.chipRow?.right?.toFixed(1)} > ${fadeStart.toFixed(1)}）`,
        targets.chipRow !== null && targets.chipRow.right > fadeStart,
        JSON.stringify({ regionRow: targets.chipRow, fadeStart }),
      );
    }

    report.metrics[`${label}-fade`] = {
      card: metrics.card,
      overlap:
        width >= 1024 && metrics.card !== null && metrics.stage !== null
          ? Number((metrics.card.right - metrics.stage.left).toFixed(2))
          : null,
      background: {
        rowY,
        fractions,
        samples: solidSamples,
        tail,
        fadeFractions,
        fadeProfile,
        cardColor: targets.cardColor,
        pageColor: targets.pageColor,
      },
      edge,
      seam,
      labels: labelReadings,
      traffic: trafficReadings,
    };
  } finally {
    await hiddenText.evaluate((element) => element.remove());
    await page.evaluate(() => {
      const headlineRow = document.querySelector(
      '[data-slot="hero-headline-row"]',
    );
    const stage = document.querySelector('[data-slot="hero-globe-stage"]');
      if (stage instanceof HTMLElement) stage.style.visibility = "";
    });
  }
}

async function openPage(
  browser,
  base,
  {
    width,
    height,
    theme,
    reducedMotion,
    locale,
    status = PUBLIC_STATUS,
    expectedNodes = NODES.length,
    waitForEmpty = false,
    deviceScaleFactor = 1,
  },
) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor,
    colorScheme: theme,
    reducedMotion,
  });
  const page = await context.newPage();
  // 3x 截图 + 像素扫描在忙碌机器上偶尔会超过 Playwright 默认 30s；
  // 只放宽整体默认超时，显式传入的短超时（如 tooltip 3s）不受影响。
  page.setDefaultTimeout(90_000);
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  await page.addInitScript(
    ({ theme, locale }) => {
      try {
        localStorage.setItem("pierwave.theme", theme);
        localStorage.setItem("pierwave.locale", locale);
      } catch {
        // ignore
      }
    },
    { theme, locale },
  );
  await page.route("**/api/v1/**", (route) => handleApi(route, status));
  await page.goto(`${base}/status`, { waitUntil: "domcontentloaded" });
  // 连续创建大量 context 时，偶发的首帧空白会让等待超时；重载一次即可恢复，
  // 不改变任何断言（第二次仍失败才真正报错）。
  for (let attempt = 0; ; attempt += 1) {
    try {
      await page.waitForSelector("[data-hero-card]", { timeout: 30_000 });
      await page.waitForSelector("[data-node-globe] [data-globe-canvas]", {
        timeout: 30_000,
      });
      await page.waitForFunction(
        (expectedNodes) => {
          const canvas = document.querySelector("[data-globe-canvas]");
          const sparklines = document.querySelectorAll(
            '[data-slot="hero-sparkline"]',
          );
          const nodes = document.querySelector("[data-node-globe]");
          const hint = document.querySelector('[data-slot="hero-region-hint"]');
          return (
            canvas instanceof HTMLCanvasElement &&
            canvas.width > 100 &&
            sparklines.length === 4 &&
            hint !== null &&
            document.querySelectorAll("[data-region-segment]").length > 0 &&
            document.querySelector('[data-slot="status-server-grid"]') !== null &&
            nodes?.getAttribute("data-globe-nodes") === String(expectedNodes)
          );
        },
        expectedNodes,
        { timeout: 30_000 },
      );
      break;
    } catch (error) {
      if (attempt >= 1) throw error;
      await page.reload({ waitUntil: "domcontentloaded" });
    }
  }
  if (waitForEmpty) {
    await page.waitForFunction(
      () =>
        document.querySelectorAll(
          '[data-slot="hero-sparkline"][data-state="empty"]',
        ).length === 4,
      null,
      { timeout: 10_000 },
    );
  }
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(350);
  return { page, context, consoleErrors };
}

async function capture(page, name, options = {}) {
  const file = `${name}.png`;
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    ...options,
  });
  report.shots.push({ name, file });
  return file;
}

async function captureLocator(page, selector, name) {
  const file = `${name}.png`;
  await page.locator(selector).screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
  });
  report.shots.push({ name, file });
  return file;
}

async function captureCanvas(page) {
  return page.locator("[data-globe-canvas]").screenshot({
    animations: "disabled",
  });
}

/** 页面内的几何 / 样式读数；不做断言，只负责取样。 */
async function measure(page) {
  return page.evaluate(() => {
    const rect = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: Number(box.left.toFixed(2)),
        top: Number(box.top.toFixed(2)),
        right: Number(box.right.toFixed(2)),
        bottom: Number(box.bottom.toFixed(2)),
        width: Number(box.width.toFixed(2)),
        height: Number(box.height.toFixed(2)),
      };
    };
    const surface = (element) => {
      if (!element) return null;
      const style = getComputedStyle(element);
      return {
        backgroundColor: style.backgroundColor,
        backgroundImage: style.backgroundImage,
        borderTopWidth: style.borderTopWidth,
        borderRightWidth: style.borderRightWidth,
        borderBottomWidth: style.borderBottomWidth,
        borderLeftWidth: style.borderLeftWidth,
        boxShadow: style.boxShadow,
        borderRadius: style.borderRadius,
        opacity: style.opacity,
      };
    };
    const text = (element) => (element ? element.textContent : null);
    const hero = document.querySelector("[data-hero]");
    const card = document.querySelector("[data-hero-card]");
    const headlineRow = document.querySelector(
      '[data-slot="hero-headline-row"]',
    );
    const stage = document.querySelector('[data-slot="hero-globe-stage"]');
    const frame = document.querySelector('[data-slot="hero-globe-frame"]');
    const toolbar = document.querySelector('[data-slot="status-toolbar"]');
    const serverGrid = document.querySelector('[data-slot="status-server-grid"]');
    const regionRow = document.querySelector(
      '[data-slot="hero-region-distribution"]',
    );
    const regionBar = document.querySelector("[data-region-bar]");
    const regionLabelRow = document.querySelector("[data-region-labels]");
    const globe = document.querySelector("[data-node-globe]");
    const disc = document.querySelector("[data-globe-disc]");
    const canvas = document.querySelector("[data-globe-canvas]");
    const hint = document.querySelector('[data-slot="hero-region-hint"]');
    const hintTooltip = document.querySelector('[data-slot="tooltip-content"]');
    const heroStyle = hero ? getComputedStyle(hero) : null;
    const serverGridStyle = serverGrid ? getComputedStyle(serverGrid) : null;
    const sparklines = [
      ...document.querySelectorAll('[data-slot="hero-sparkline"]'),
    ];
    const kpiColumns = [
      ...document.querySelectorAll('[data-slot="hero-kpi-column"]'),
    ];
    const tooltip = document.querySelector("[data-globe-tooltip]");
    const resolveVar = (name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      probe.style.position = "absolute";
      probe.style.pointerEvents = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    // 把半透明点阵色按真实透明度叠在页面底色上，量「显示出来的」颜色与对比度。
    // 中性点 0.48 / 亮区 0.9 都乘在 token 自身的 alpha 之上。
    const makeSurface = () => {
      const surface = document.createElement("canvas");
      surface.width = 1;
      surface.height = 1;
      return surface.getContext("2d", { willReadFrequently: true });
    };
    const luminance = (pixel) => {
      const channel = (value) => {
        const normalized = value / 255;
        return normalized <= 0.03928
          ? normalized / 12.92
          : ((normalized + 0.055) / 1.055) ** 2.4;
      };
      return (
        0.2126 * channel(pixel[0]) +
        0.7152 * channel(pixel[1]) +
        0.0722 * channel(pixel[2])
      );
    };
    const contrastOf = (a, b) => {
      const high = Math.max(luminance(a), luminance(b));
      const low = Math.min(luminance(a), luminance(b));
      return Number(((high + 0.05) / (low + 0.05)).toFixed(2));
    };
    const background = resolveVar("--background");
    const composite = (foreground, alpha) => {
      const surfaceCtx = makeSurface();
      if (!surfaceCtx) return null;
      surfaceCtx.globalAlpha = 1;
      surfaceCtx.fillStyle = background;
      surfaceCtx.fillRect(0, 0, 1, 1);
      const base = [...surfaceCtx.getImageData(0, 0, 1, 1).data];
      surfaceCtx.globalAlpha = alpha;
      surfaceCtx.fillStyle = foreground;
      surfaceCtx.fillRect(0, 0, 1, 1);
      const drawn = [...surfaceCtx.getImageData(0, 0, 1, 1).data];
      return { base, drawn };
    };
    const contrastOver = (foreground, alpha = 1) => {
      const surface = composite(foreground, alpha);
      return surface ? contrastOf(surface.base, surface.drawn) : null;
    };
    const dot = resolveVar("--globe-dot");
    // 标记的「图形」对比取描边 / 实心色：白底本身不是对比来源。
    const nodePalette = {
      online: resolveVar("--globe-marker-stroke"),
      partial: resolveVar("--globe-marker-abnormal"),
      offline: resolveVar("--globe-offline"),
    };
    const theme = document.documentElement.dataset.theme;
    // 旧版点阵 = muted-foreground 60%；保留同一套叠色算法作为对照。
    const legacyDot = `color-mix(in oklab, ${
      theme === "light" ? "oklch(0.52 0.035 265.1)" : "oklch(0.7 0.015 285)"
    } 60%, transparent)`;
    const neutralAlpha = Number(
      globe?.getAttribute("data-globe-dot-alpha") ?? "0.7",
    );
    const edgeScale = Number(
      globe?.getAttribute("data-globe-dot-edge-scale") ?? "0.55",
    );
    const lightStrength = Number(
      globe?.getAttribute("data-globe-light-strength") ?? "0.16",
    );
    const neutralSurface = composite(dot, neutralAlpha);
    const contrast = {
      neutral: neutralSurface
        ? contrastOf(neutralSurface.base, neutralSurface.drawn)
        : null,
      dot: contrastOver(dot),
      online: contrastOver(nodePalette.online),
      partial: contrastOver(nodePalette.partial),
      offline: contrastOver(nodePalette.offline),
    };
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      theme: document.documentElement.dataset.theme ?? null,
      lang: document.documentElement.lang ?? null,
      colors: {
        background,
        dot,
        nodePalette,
        neutralSurface: neutralSurface
          ? neutralSurface.drawn.slice(0, 3)
          : null,
      },
      neutralAlpha,
      edgeScale,
      lightStrength,
      contrast,
      hero: rect(hero),
      heroGrid: heroStyle
        ? {
            gridTemplateColumns: heroStyle.gridTemplateColumns,
            columnGap: heroStyle.columnGap,
            rowGap: heroStyle.rowGap,
            display: heroStyle.display,
          }
        : null,
      card: rect(card),
      cardPaddingX: card
        ? parseFloat(getComputedStyle(card).paddingLeft) +
          parseFloat(getComputedStyle(card).paddingRight)
        : null,
      cardPaddingLeft: card
        ? parseFloat(getComputedStyle(card).paddingLeft)
        : null,
      cardPaddingRight: card
        ? parseFloat(getComputedStyle(card).paddingRight)
        : null,
      cardSurface: surface(card),
      cardBorder: card
        ? (() => {
            const style = getComputedStyle(card, "::before");
            return {
              content: style.content,
              borderTopWidth: style.borderTopWidth,
              borderRightWidth: style.borderRightWidth,
              borderBottomWidth: style.borderBottomWidth,
              borderLeftWidth: style.borderLeftWidth,
              borderRightColor: style.borderRightColor,
              maskImage: style.maskImage,
              webkitMaskImage: style.webkitMaskImage,
            };
          })()
        : null,
      stage: rect(stage),
      stageSurface: surface(stage),
      frame: rect(frame),
      frameSurface: surface(frame),
      /** 工具栏：用来验证卡片底边到工具栏只隔 Status.tsx 的 `mt-4`。 */
      toolbar: rect(toolbar),
      // 主状态行（重做后）：定性标签（图标 + 文字）+ 三个计数，直接落在卡片
      // 内容盒里——不再有胶囊外壳、分隔线、状态点，也没有在线占比比例条。
      headline: (() => {
        const root = document.querySelector('[data-slot="hero-headline"]');
        if (!root) return null;
        const style = getComputedStyle(root);
        const label = root.querySelector('[data-slot="hero-status-label"]');
        const labelStyle = label ? getComputedStyle(label) : null;
        const verdictText = root.querySelector(
          "[data-hero-headline-verdict-text]",
        );
        const countItems = [...root.querySelectorAll("[data-hero-count]")].map(
          (element) => {
            const number = element.querySelector("[data-hero-count-number]");
            const countLabel = element.querySelector("[data-hero-count-label]");
            const countDot = element.querySelector("[data-hero-count-dot]");
            return {
              kind: element.getAttribute("data-hero-count"),
              value: Number(element.getAttribute("data-hero-count-value")),
              text: element.textContent,
              number: number?.textContent ?? null,
              numberFontWeight: number
                ? getComputedStyle(number).fontWeight
                : null,
              numberColor: number ? getComputedStyle(number).color : null,
              label: countLabel?.textContent ?? null,
              labelColor: countLabel ? getComputedStyle(countLabel).color : null,
              dot: countDot ? getComputedStyle(countDot).backgroundColor : null,
              rect: rect(element),
            };
          },
        );
        const order = [...root.children]
          .map((element) => {
            if (element.hasAttribute("data-hero-headline-verdict")) {
              return "verdict";
            }
            if (
              element.hasAttribute("data-hero-headline-counts") ||
              element.getAttribute("data-slot") === "hero-headline-counts"
            ) {
              return "counts";
            }
            return null;
          })
          .filter(Boolean);
        // 低可用率从标题行里搬到了「24h 可用率」数值右侧、同一基线。
        const lowAvailability = document.querySelector(
          '[data-slot="hero-kpi-low-availability"]',
        );
        const lowStyle = lowAvailability
          ? getComputedStyle(lowAvailability)
          : null;
        const uptimeColumn = document.querySelector(
          '[data-slot="hero-kpi-column"][data-kpi="uptime"]',
        );
        const uptimeValue = uptimeColumn?.querySelector(
          '[data-slot="hero-kpi-value"]',
        );
        const lowDot = lowAvailability?.querySelector("span[aria-hidden]");
        const lowBox = lowAvailability?.getBoundingClientRect() ?? null;
        const valueBox = uptimeValue?.getBoundingClientRect() ?? null;
        return {
          rect: rect(root),
          text: root.textContent,
          display: style.display,
          flexWrap: style.flexWrap,
          gap: style.columnGap,
          fontSize: style.fontSize,
          order,
          separators: root.querySelectorAll(
            "[data-hero-headline-separator]",
          ).length,
          // 比例条已删除：DOM 里不能再出现它的容器 / 分段。
          ratioBar: document.querySelectorAll(
            '[data-slot="hero-status-bar"]',
          ).length,
          ratioSegments: document.querySelectorAll(
            "[data-hero-status-segment]",
          ).length,
          verdict: {
            kind: label?.getAttribute("data-hero-verdict") ?? null,
            text: verdictText?.textContent ?? null,
            fontWeight: verdictText
              ? getComputedStyle(verdictText).fontWeight
              : null,
            fontSize: labelStyle?.fontSize ?? null,
            color: labelStyle?.color ?? null,
            backgroundColor: labelStyle?.backgroundColor ?? null,
            borderColor: labelStyle?.borderTopColor ?? null,
            borderRadius: labelStyle?.borderRadius ?? null,
            icon: rect(label?.querySelector("svg")),
            rect: rect(label),
          },
          counts: countItems,
          countsRect: rect(
            root.querySelector('[data-slot="hero-headline-counts"]'),
          ),
          lowAvailability:
            lowAvailability === null || lowAvailability === undefined
              ? null
              : {
                  text: lowAvailability.textContent,
                  count: Number(
                    lowAvailability.getAttribute("data-hero-low-availability"),
                  ),
                  rect: rect(lowAvailability),
                  title: lowAvailability.getAttribute("title"),
                  fontSize: lowStyle?.fontSize ?? null,
                  color: lowStyle?.color ?? null,
                  dot: lowDot ? getComputedStyle(lowDot).backgroundColor : null,
                  inUptimeColumn:
                    uptimeColumn !== null &&
                    uptimeColumn.contains(lowAvailability),
                  valueRect: rect(uptimeValue),
                  sameRowAsValue:
                    lowBox !== null &&
                    valueBox !== null &&
                    lowBox.left >= valueBox.right - 1 &&
                    lowBox.top >= valueBox.top - 2 &&
                    lowBox.bottom <= valueBox.bottom + 2,
                },
        };
      })(),
      headlineStats: (() => {
        const root = document.querySelector('[data-slot="hero-headline"]');
        if (!root) return null;
        return {
          kind: root.getAttribute("data-hero-headline-kind"),
          verdict: root.getAttribute("data-hero-headline-verdict"),
          online: Number(root.getAttribute("data-hero-online")),
          abnormal: Number(root.getAttribute("data-hero-abnormal")),
          offline: Number(root.getAttribute("data-hero-offline")),
          total: Number(root.getAttribute("data-hero-total")),
          lowAvailability: Number(
            root.getAttribute("data-hero-low-availability"),
          ),
        };
      })(),
      filterCounts: (() => {
        const group = document.querySelector(
          '[role="group"][aria-label="筛选节点"]',
        );
        if (!group) return null;
        return [...group.querySelectorAll("button")].map((button) => ({
          label:
            button.getAttribute("aria-label") ??
            (button.textContent ?? "").replace(/\d+\s*$/, "").trim(),
          text: button.textContent,
        }));
      })(),
      busiestIcon: (() => {
        const icon = document.querySelector('[data-slot="hero-busiest-icon"]');
        return icon
          ? { ...rect(icon), color: getComputedStyle(icon).color }
          : null;
      })(),
      busiest: (() => {
        const badge = document.querySelector(
          '[data-slot="hero-busiest-badge"]',
        );
        if (!badge) return null;
        const style = getComputedStyle(badge);
        const icon = badge.querySelector('[data-slot="hero-busiest-icon"]');
        const name = badge.querySelector('[data-slot="hero-busiest-name"]');
        const load = badge.querySelector('[data-slot="hero-busiest-load"]');
        return {
          ...rect(badge),
          text: badge.textContent,
          background: style.backgroundColor,
          borderRadius: style.borderRadius,
          fontSize: style.fontSize,
          icon: icon ? rect(icon) : null,
          name: name?.textContent ?? null,
          nameTitle: name?.getAttribute("title") ?? null,
          load: load
            ? { text: load.textContent, color: getComputedStyle(load).color }
            : null,
          loadValue: load
            ? Number((load.textContent ?? "").replace(/[()]/g, ""))
            : null,
        };
      })(),
      sections: [
        {
          name: "headline",
          rect: rect(headlineRow),
        },
        {
          name: "stats",
          rect: rect(document.querySelector('[data-slot="hero-kpi-section"]')),
        },
        {
          name: "regions",
          rect: rect(regionRow),
          insetTop: regionRow
            ? parseFloat(getComputedStyle(regionRow).paddingTop)
            : 0,
        },
      ].filter((section) => section.rect !== null),
      globe: rect(globe),
      globePosition: globe ? getComputedStyle(globe).position : null,
      globeAriaHidden: globe?.getAttribute("aria-hidden") ?? null,
      globeMode: globe?.getAttribute("data-globe-mode") ?? null,
      globeFacing: globe?.getAttribute("data-globe-facing") ?? null,
      globeAuto: globe?.getAttribute("data-globe-auto") ?? null,
      globeRotation: Number(globe?.getAttribute("data-globe-rotation") ?? "NaN"),
      globePitch: Number(globe?.getAttribute("data-globe-pitch") ?? "NaN"),
      globeTween: globe?.getAttribute("data-globe-tween") ?? null,
      focusContinent: globe?.getAttribute("data-globe-focus-continent") ?? null,
      focusLon: Number(globe?.getAttribute("data-globe-focus-lon") ?? "NaN"),
      focusLat: Number(globe?.getAttribute("data-globe-focus-lat") ?? "NaN"),
      focusDimAlpha: Number(
        globe?.getAttribute("data-globe-focus-dim-alpha") ?? "NaN",
      ),
      focusMs: Number(globe?.getAttribute("data-globe-focus-ms") ?? "NaN"),
      rotationSpeed: Number(
        globe?.getAttribute("data-globe-rotation-speed") ?? "NaN",
      ),
      rotationPeriod: Number(
        globe?.getAttribute("data-globe-rotation-period") ?? "NaN",
      ),
      globeNodes: globe?.getAttribute("data-globe-nodes") ?? null,
      globeAggregated: globe?.getAttribute("data-globe-aggregated") ?? null,
      globeResumeMs: globe?.getAttribute("data-globe-resume-ms") ?? null,
      globeHover: globe?.getAttribute("data-globe-hover") ?? null,
      shapeOnline: globe?.getAttribute("data-globe-node-shape-online") ?? null,
      shapePartial: globe?.getAttribute("data-globe-node-shape-partial") ?? null,
      shapeOffline: globe?.getAttribute("data-globe-node-shape-offline") ?? null,
      globeHovered: globe?.getAttribute("data-globe-hovered") ?? null,
      statusCounts: {
        online: Number(globe?.getAttribute("data-globe-status-online") ?? "-1"),
        partial: Number(globe?.getAttribute("data-globe-status-partial") ?? "-1"),
        offline: Number(globe?.getAttribute("data-globe-status-offline") ?? "-1"),
      },
      globeInsideCard:
        globe instanceof Element && card instanceof Element
          ? card.contains(globe)
          : null,
      landSamples: Number(
        globe?.getAttribute("data-globe-land-samples") ?? "0",
      ),
      disc: rect(disc),
      canvas: canvas
        ? { width: canvas.width, height: canvas.height }
        : null,
      base: surface(document.querySelector("[data-globe-base]")),
      baseBeforeCanvas:
        document.querySelector("[data-globe-base]") &&
        canvas &&
        Boolean(
          document
            .querySelector("[data-globe-base]")
            .compareDocumentPosition(canvas) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      sheen: surface(document.querySelector("[data-globe-sheen]")),
      groundShadow: (() => {
        const element = document.querySelector("[data-globe-shadow]");
        if (!element) return null;
        const style = getComputedStyle(element);
        return {
          filter: style.filter,
          opacity: style.opacity,
          backgroundColor: style.backgroundColor,
          rect: rect(element),
        };
      })(),
      canvasMask: (() => {
        if (!(canvas instanceof HTMLCanvasElement)) return null;
        const style = getComputedStyle(canvas);
        return {
          maskImage: style.maskImage,
          webkitMaskImage: style.webkitMaskImage,
        };
      })(),
      rimExists: document.querySelector("[data-globe-rim]") !== null,
      glowExists: document.querySelector("[data-globe-glow]") !== null,
      ringExists: document.querySelector("[data-globe-breathe]") !== null,
      outlineExists: document.querySelector("[data-globe-outline]") !== null,
      hint: {
        tag: hint ? hint.tagName : null,
        ariaLabel: hint?.getAttribute("aria-label") ?? null,
        placement: hint?.getAttribute("data-globe-hint-placement") ?? null,
        // 按钮里不应再有常驻文案；tooltip 打开时正文在 portal 里，不在此节点内。
        visibleText: hint ? hint.textContent.trim() : null,
        hasTextSlot:
          hint?.querySelector("[data-globe-hint-text]") !== null &&
          hint?.querySelector("[data-globe-hint-text]") !== undefined,
        fontSize: hint ? getComputedStyle(hint).fontSize : null,
        color: hint ? getComputedStyle(hint).color : null,
        backgroundColor: hint ? getComputedStyle(hint).backgroundColor : null,
        borderRadius: hint ? getComputedStyle(hint).borderRadius : null,
        icon: rect(hint?.querySelector("svg")),
        rect: rect(hint),
        tooltip: hintTooltip
          ? {
              text: text(hintTooltip),
              fontSize: getComputedStyle(hintTooltip).fontSize,
              rect: rect(hintTooltip),
            }
          : null,
      },
      heroAria: card?.getAttribute("aria-label") ?? null,
      mutedForeground: resolveVar("--muted-foreground"),
      foreground: resolveVar("--foreground"),
      muted: resolveVar("--muted"),
      palette: {
        primary: resolveVar("--primary"),
        online: resolveVar("--success"),
        partial: resolveVar("--warning"),
        offline: resolveVar("--destructive"),
      },
      regionStatusColors: (() => {
        const read = (className) => {
          const probe = document.createElement("span");
          probe.className = className;
          probe.style.pointerEvents = "none";
          document.body.appendChild(probe);
          const color = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return color;
        };
        return {
          online: read("bg-success-fill"),
          partial: read("bg-warning-fill"),
          offline: read("bg-destructive-fill"),
        };
      })(),
      // 用与 Hero 相同的 color-mix 公式算一份品牌色阶参考值：段底色必须逐档
      // 命中它，才能证明条完全由 `--primary` 派生、不含红 / 橙。
      regionRampColors: [0.85, 0.65, 0.5, 0.38, 0.26, 0.18].map((opacity) => {
        const probe = document.createElement("span");
        probe.style.pointerEvents = "none";
        probe.style.backgroundColor = `color-mix(in oklab, var(--primary) ${opacity * 100}%, transparent)`;
        document.body.appendChild(probe);
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
      }),
      serverGrid: rect(serverGrid),
      serverGridColumns: serverGridStyle
        ? serverGridStyle.gridTemplateColumns
        : null,
      serverGridGap: serverGridStyle ? serverGridStyle.columnGap : null,
      serverCards: serverGrid
        ? [...serverGrid.children].slice(0, 4).map((element) => rect(element))
        : [],
      // 卡内副行只应有「发行版 · 虚拟化 · 架构」；延迟不许再出现。
      serverCardTexts: serverGrid
        ? [...serverGrid.children].map(
            (element) =>
              element.textContent?.replace(/\s+/g, " ").trim() ?? "",
          )
        : [],
      regionRow: rect(regionRow),
      regionHeader: rect(document.querySelector("[data-region-header]")),
      regionTitle: rect(document.querySelector("[data-region-title]")),
      regionLabelRows: [
        ...document.querySelectorAll("[data-region-label]"),
      ].map((element) =>
        Number(element.getBoundingClientRect().top.toFixed(2)),
      ),
      regionBar: rect(regionBar),
      regionBarRadius: regionBar
        ? getComputedStyle(regionBar).borderRadius
        : null,
      regionBarStyle: (() => {
        if (!regionBar) return null;
        const style = getComputedStyle(regionBar);
        return {
          height: style.height,
          gap: style.columnGap,
          display: style.display,
        };
      })(),
      segmentRadius: (() => {
        const segment = document.querySelector("[data-region-segment]");
        return segment ? getComputedStyle(segment).borderRadius : null;
      })(),
      regionLabelRow: rect(regionLabelRow),
      regionLabelRowStyle: regionLabelRow
        ? {
            flexWrap: getComputedStyle(regionLabelRow).flexWrap,
            columnGap: getComputedStyle(regionLabelRow).columnGap,
          }
        : null,
      emptyHintAttr: card?.getAttribute("data-hero-empty-hint") ?? null,
      emptyLabelCount: document.querySelectorAll(
        '[data-slot="hero-sparkline-empty-label"]',
      ).length,
      emptyLabels: [
        ...document.querySelectorAll(
          '[data-slot="hero-sparkline-empty-label"]',
        ),
      ].map((element) => ({ ...rect(element), text: element.textContent })),
      emptyBaselineCount: document.querySelectorAll(
        '[data-slot="hero-sparkline-empty-baseline"]',
      ).length,
      segments: [...document.querySelectorAll("[data-region-segment]")].map(
        (element) => {
          const style = getComputedStyle(element);
          return {
            ...rect(element),
            continent: element.getAttribute("data-region-continent"),
            status: element.getAttribute("data-region-status"),
            total: Number(element.getAttribute("data-region-total")),
            online: Number(element.getAttribute("data-region-online")),
            share: Number(element.getAttribute("data-region-share")),
            active: element.getAttribute("data-region-active"),
            dimmed: element.getAttribute("data-region-dimmed"),
            fill: element.getAttribute("data-region-fill"),
            ramp: Number(element.getAttribute("data-region-ramp-opacity")),
            ariaLabel: element.getAttribute("aria-label"),
            background: style.backgroundColor,
            opacity: Number(style.opacity),
            borderRightWidth: Number.parseFloat(style.borderRightWidth),
            color: style.color,
          };
        },
      ),
      labels: [...document.querySelectorAll("[data-region-label]")].map(
        (element) => {
          const style = getComputedStyle(element);
          return {
            ...rect(element),
            continent: element.getAttribute("data-region-continent"),
            status: element.getAttribute("data-region-status"),
            total: Number(element.getAttribute("data-region-total")),
            online: Number(element.getAttribute("data-region-online")),
            share: Number(element.getAttribute("data-region-share")),
              active: element.getAttribute("data-region-label-active"),
            text: element.textContent,
            fontSize: style.fontSize,
            fontWeight: style.fontWeight,
            color: style.color,
            whiteSpace: style.whiteSpace,
            borderRightWidth: Number.parseFloat(style.borderRightWidth),
            ramp: Number(
              element.getAttribute("data-region-label-ramp-opacity"),
            ),
            offlineCount: Number(
              element.getAttribute("data-region-label-offline-count"),
            ),
            degradedCount: Number(
              element.getAttribute("data-region-label-degraded-count"),
            ),
            // 图例色块（品牌色阶，只表达占比）取代了旧的状态圆点。
            swatch: (() => {
              const swatch = element.querySelector(
                "[data-region-label-swatch]",
              );
              if (!swatch) return null;
              const swatchStyle = getComputedStyle(swatch);
              return {
                fill: swatch.getAttribute("data-region-fill"),
                background: swatchStyle.backgroundColor,
                width: rect(swatch)?.width ?? null,
                borderRadius: swatchStyle.borderRadius,
              };
            })(),
            dot: element.querySelector("[data-region-label-dot]") !== null,
            countText: (() => {
              const count = element.querySelector(
                "[data-region-label-count]",
              );
              return count ? count.textContent.trim() : null;
            })(),
            offlineNote: (() => {
              const note = element.querySelector(
                "[data-region-label-offline]",
              );
              return note
                ? { text: note.textContent, color: getComputedStyle(note).color }
                : null;
            })(),
            degradedNote: (() => {
              const note = element.querySelector(
                "[data-region-label-degraded]",
              );
              return note
                ? { text: note.textContent, color: getComputedStyle(note).color }
                : null;
            })(),
            countVisible: (() => {
              const count = element.querySelector(
                "[data-region-label-count]",
              );
              return count ? getComputedStyle(count).display !== "none" : false;
            })(),
          };
        },
      ),
      sparklines: sparklines.map((element) => ({
        ...rect(element),
        kind: element.getAttribute("data-kind"),
        state: element.getAttribute("data-state"),
        emptyHint: element.getAttribute("data-empty-hint"),
        aria: element.getAttribute("aria-label"),
      })),
      kpiColumns: kpiColumns.map((element) => {
        const style = getComputedStyle(element);
        const before = getComputedStyle(element, "::before");
        return {
          ...rect(element),
          kpi: element.getAttribute("data-kpi"),
          borderLeftWidth: Number.parseFloat(style.borderLeftWidth),
          borderRightWidth: Number.parseFloat(style.borderRightWidth),
          borderRightColor: style.borderRightColor,
          divider: {
            content: before.content,
            position: before.position,
            width: before.width,
            height: before.height,
            left: before.left,
            backgroundColor: before.backgroundColor,
          },
        };
      }),
      tooltip: tooltip
        ? {
            country: tooltip.getAttribute("data-globe-tooltip-country"),
            status: tooltip.getAttribute("data-globe-tooltip-status"),
            name: text(tooltip.querySelector("[data-globe-tooltip-name]")),
            counts: text(tooltip.querySelector("[data-globe-tooltip-counts]")),
            countsNumeric: (() => {
              const element = tooltip.querySelector(
                "[data-globe-tooltip-counts]",
              );
              return element
                ? {
                    fontVariantNumeric: getComputedStyle(element)
                      .fontVariantNumeric,
                    fontSize: getComputedStyle(element).fontSize,
                    color: getComputedStyle(element).color,
                  }
                : null;
            })(),
            statusLine: text(
              tooltip.querySelector("[data-globe-tooltip-status-line]"),
            ),
            tone: tooltip
              .querySelector("[data-globe-tooltip-status-line]")
              ?.getAttribute("data-globe-tooltip-tone") ?? null,
            statusColor: (() => {
              const line = tooltip.querySelector(
                "[data-globe-tooltip-status-line]",
              );
              return line ? getComputedStyle(line).color : null;
            })(),
            badge: (() => {
              const badge = tooltip.querySelector(
                "[data-globe-tooltip-status-badge]",
              );
              if (!badge) return null;
              const style = getComputedStyle(badge);
              return {
                text: badge.textContent,
                color: style.color,
                backgroundColor: style.backgroundColor,
                borderColor: style.borderTopColor,
                rect: rect(badge),
                mark: (() => {
                  const mark = badge.firstElementChild;
                  if (!mark) return null;
                  const style = getComputedStyle(mark);
                  return {
                    backgroundColor: style.backgroundColor,
                    borderColor: style.borderTopColor,
                    borderWidth: style.borderTopWidth,
                  };
                })(),
              };
            })(),
            separators: tooltip.querySelectorAll(
              "[data-globe-tooltip-separator]",
            ).length,
            nodes: [
              ...tooltip.querySelectorAll("[data-globe-tooltip-node]"),
            ].map((row) => ({
              name:
                row.querySelector("[data-globe-tooltip-node-name]")
                  ?.textContent ?? null,
              latency:
                row.querySelector("[data-globe-tooltip-node-latency]")
                  ?.textContent ?? null,
              state:
                row.querySelector("[data-globe-tooltip-node-state]")
                  ?.textContent ?? null,
              status: row.getAttribute("data-globe-tooltip-node-status"),
              rect: rect(row),
              fontSize: getComputedStyle(row).fontSize,
            })),
            names: [
              ...tooltip.querySelectorAll("[data-globe-tooltip-node-name]"),
            ].map((node) => node.textContent ?? ""),
            namesText: text(tooltip.querySelector("[data-globe-tooltip-names]")),
            namesGridColumns: (() => {
              const element = tooltip.querySelector(
                "[data-globe-tooltip-names]",
              );
              return element
                ? getComputedStyle(element).gridTemplateColumns
                : null;
            })(),
            text: tooltip.textContent,
            rect: rect(tooltip),
            surface: (() => {
              const style = getComputedStyle(tooltip);
              return {
                backgroundColor: style.backgroundColor,
                popover: resolveVar("--popover"),
                borderTopWidth: style.borderTopWidth,
                borderColor: style.borderTopColor,
                boxShadow: style.boxShadow,
                borderRadius: style.borderRadius,
              };
            })(),
          }
        : null,
    };
  });
}

/** 解析 `868px 460px` 这类计算后的 grid 轨道宽度。 */
function parseTracks(value) {
  return (value ?? "")
    .split(" ")
    .map((track) => Number.parseFloat(track))
    .filter((size) => Number.isFinite(size));
}

const MAX_SECTION_GAP = 28;
/** 地区分布贴底后，与上方图表之间至少留出的呼吸空间。 */
const MIN_REGION_GAP = 12;
/** 呼吸空间上限：卡片高度固定 240，间距不可能无限大；超过说明布局漂了。 */
const MAX_REGION_GAP = 72;

/** 三段（标题行 / 统计 / 地区分布）之间的实际视觉间距。 */
function sectionGaps(metrics) {
  return metrics.sections.slice(1).map((section, index) => {
    const previous = metrics.sections[index];
    return {
      from: previous.name,
      to: section.name,
      gap: Number(
        (
          section.rect.top +
          (section.insetTop ?? 0) -
          previous.rect.bottom
        ).toFixed(2),
      ),
    };
  });
}

/**
 * 卡片内部段间距：
 * - 标题行 → KPI 仍是 16px（gap-4），上限 28px；
 * - KPI 图表 → 地区分布：≥lg 卡片被拉伸到 240px，`mt-auto` 把多余高度全部
 *   变成这一段呼吸空间（≥12px）；390 是自然高度，仍是 16px gap + 4px pt-1。
 */
function assertSectionGaps(label, metrics) {
  const wide = (metrics.viewport?.width ?? 0) >= 1024;
  const gaps = sectionGaps(metrics);
  check(
    `${label}: 标题行 → KPI 段间距 ≤${MAX_SECTION_GAP}px`,
    gaps.length === 2 && gaps[0].gap >= 0 && gaps[0].gap <= MAX_SECTION_GAP,
    JSON.stringify(gaps),
  );
  check(
    wide
      ? `${label}: KPI 图表 → 地区分布间距 ≥${MIN_REGION_GAP}px（贴底呼吸空间）`
      : `${label}: 390 自然高度下 KPI 图表 → 地区分布间距 16–20px`,
    gaps.length === 2 &&
      (wide
        ? gaps[1].gap >= MIN_REGION_GAP && gaps[1].gap <= MAX_REGION_GAP
        : gaps[1].gap >= 15.5 && gaps[1].gap <= 20.5),
    JSON.stringify(gaps),
  );
}

function assertCommon(label, metrics, hintAria) {
  check(`${label}: 四条迷你趋势线都在`, metrics.sparklines.length === 4);
  check(
    `${label}: 地球 aria-hidden（装饰层，不抢读屏）`,
    metrics.globeAriaHidden === "true",
    String(metrics.globeAriaHidden),
  );
  check(
    `${label}: 13 个国家节点 + 1.5° 陆地点阵已采样`,
    metrics.globeNodes === String(NODES.length) && metrics.landSamples > 6_000,
    JSON.stringify({
      nodes: metrics.globeNodes,
      samples: metrics.landSamples,
    }),
  );
  check(
    `${label}: 三档状态计数（8 绿 / 2 橙 / 3 红）`,
    metrics.statusCounts.online === STATUS_COUNTS.online &&
      metrics.statusCounts.partial === STATUS_COUNTS.partial &&
      metrics.statusCounts.offline === STATUS_COUNTS.offline,
    JSON.stringify(metrics.statusCounts),
  );
  check(
    `${label}: 没有横向溢出`,
    metrics.scrollWidth <= metrics.viewport.width + 1 &&
      metrics.bodyScrollWidth <= metrics.viewport.width + 1,
    JSON.stringify({
      scrollWidth: metrics.scrollWidth,
      bodyScrollWidth: metrics.bodyScrollWidth,
      viewport: metrics.viewport.width,
    }),
  );
  check(
    `${label}: 主题与语言已应用`,
    ["dark", "light"].includes(metrics.theme) && metrics.lang !== null,
    JSON.stringify({ theme: metrics.theme, lang: metrics.lang }),
  );
  // 点 / 节点对比度：用画布把半透明点阵叠在页面底色上实测。
  const contrast = metrics.contrast;
  check(
    `${label}: 中心陆地点透明度 0.7 / 球缘尺寸 0.55 / 左上光源 0.16`,
    Math.abs(metrics.neutralAlpha - 0.7) < 1e-9 &&
      Math.abs(metrics.edgeScale - 0.55) < 1e-9 &&
      Math.abs(metrics.lightStrength - 0.16) < 1e-9,
    JSON.stringify({
      alpha: metrics.neutralAlpha,
      edge: metrics.edgeScale,
      light: metrics.lightStrength,
    }),
  );
  check(
    `${label}: 中性点提高大陆对比但仍低于正文（1.3–4.5:1）`,
    typeof contrast?.neutral === "number" &&
      contrast.neutral >= 1.3 &&
      contrast.neutral <= 4.5,
    JSON.stringify({ neutral: contrast?.neutral }),
  );
  check(
    `${label}: 亮色中性点合成是 #64748B 叠球面后的 slate 灰（约 #8f9bad）`,
    metrics.theme !== "light" ||
      (Array.isArray(metrics.colors?.neutralSurface) &&
        Math.abs(metrics.colors.neutralSurface[0] - 143) <= 12 &&
        Math.abs(metrics.colors.neutralSurface[1] - 155) <= 12 &&
        Math.abs(metrics.colors.neutralSurface[2] - 173) <= 12),
    JSON.stringify(metrics.colors?.neutralSurface),
  );
  check(
    `${label}: 三态节点色对页面底色 ≥3:1（图形对比）`,
    ["online", "partial", "offline"].every(
      (status) => contrast?.[status] >= 3,
    ),
    JSON.stringify(contrast),
  );
  check(
    `${label}: 标记形状 = 白底灰边 / 白底红边 / 红色实心，聚合节点 ${metrics.globeAggregated} 个`,
    metrics.shapeOnline === "white-ring" &&
      metrics.shapePartial === "red-ring" &&
      metrics.shapeOffline === "red-solid" &&
      Number(metrics.globeAggregated) > 0,
    JSON.stringify({
      online: metrics.shapeOnline,
      partial: metrics.shapePartial,
      offline: metrics.shapeOffline,
      aggregated: metrics.globeAggregated,
    }),
  );
  check(
    `${label}: 松手恢复时间 3000ms，悬停状态可读`,
    metrics.globeResumeMs === "3000" &&
      (metrics.globeHover === "true" || metrics.globeHover === "false"),
    JSON.stringify({
      resume: metrics.globeResumeMs,
      hover: metrics.globeHover,
    }),
  );
  check(
    `${label}: 自转配置 0.08 rad/s（约 78.5s 一圈）`,
    Math.abs(metrics.rotationSpeed - 0.08) < 1e-9 &&
      Math.abs(metrics.rotationPeriod - 78.5) <= 0.1,
    JSON.stringify({
      speed: metrics.rotationSpeed,
      period: metrics.rotationPeriod,
    }),
  );
  // 地球不在卡片里：卡片不再为它留白。
  check(
    `${label}: 地球在 KPI 卡片之外`,
    metrics.globeInsideCard === false,
    String(metrics.globeInsideCard),
  );
  check(
    `${label}: 地球不绝对定位`,
    metrics.globePosition !== "absolute",
    String(metrics.globePosition),
  );
  // 图例说明是「地区分布」行末一个带无障碍名称的 `?` 按钮，完整说明收进 tooltip。
  check(
    `${label}: 图例提示是带 aria-label 的可聚焦按钮`,
    metrics.hint.tag === "BUTTON" && metrics.hint.ariaLabel === hintAria,
    JSON.stringify({
      tag: metrics.hint.tag,
      ariaLabel: metrics.hint.ariaLabel,
      expected: hintAria,
    }),
  );
  check(
    `${label}: 按钮里没有常驻文案（不再是「拖拽旋转 · 悬停查看」）`,
    metrics.hint.visibleText === "" && metrics.hint.hasTextSlot === false,
    JSON.stringify({
      text: metrics.hint.visibleText,
      hasTextSlot: metrics.hint.hasTextSlot,
    }),
  );
  // 球体不画轮廓，只有一层极淡光晕；光晕在画布之前（垫在点阵背后）。
  check(
    `${label}: 不画球体轮廓`,
    metrics.outlineExists === false,
    String(metrics.outlineExists),
  );
  check(
    `${label}: 没有旧版 primary 光晕 / 呼吸环`,
    metrics.glowExists === false && metrics.ringExists === false,
    JSON.stringify({
      glow: metrics.glowExists,
      ring: metrics.ringExists,
    }),
  );
  check(
    `${label}: 球体是左上 35%/28% 的径向渐变`,
    metrics.baseBeforeCanvas === true &&
      metrics.base !== null &&
      typeof metrics.base.backgroundImage === "string" &&
      metrics.base.backgroundImage.includes("radial-gradient") &&
      metrics.base.backgroundImage.includes("35% 28%"),
    JSON.stringify({
      beforeCanvas: metrics.baseBeforeCanvas,
      backgroundImage: metrics.base?.backgroundImage,
    }),
  );
  check(
    `${label}: 球体没有 1px 均匀描边（border 全为 0）`,
    metrics.base !== null &&
      metrics.base.borderTopWidth === "0px" &&
      metrics.base.borderRightWidth === "0px" &&
      metrics.base.borderBottomWidth === "0px" &&
      metrics.base.borderLeftWidth === "0px" &&
      metrics.rimExists === false,
    JSON.stringify({
      base: metrics.base,
      rimExists: metrics.rimExists,
    }),
  );
  check(
    `${label}: 球底有右下暗 / 左上亮内阴影与 0 24px 40px -24px 落影`,
    metrics.base !== null &&
      typeof metrics.base.boxShadow === "string" &&
      metrics.base.boxShadow.includes("inset") &&
      metrics.base.boxShadow.includes("0px 24px 40px -24px"),
    JSON.stringify(metrics.base?.boxShadow),
  );
  check(
    `${label}: 左上白色高光椭圆存在（亮色 opacity 0.5）`,
    metrics.sheen !== null &&
      typeof metrics.sheen.backgroundImage === "string" &&
      metrics.sheen.backgroundImage.includes("radial-gradient") &&
      Math.abs(Number(metrics.sheen.opacity) - (metrics.theme === "light" ? 0.5 : 0.12)) < 1e-6,
    JSON.stringify(metrics.sheen),
  );
  check(
    `${label}: 球下方淡椭圆落影（blur 24px、opacity 0.1/0.12）`,
    metrics.groundShadow !== null &&
      metrics.groundShadow.filter.includes("blur(24px)") &&
      Math.abs(
        Number(metrics.groundShadow.opacity) -
          (metrics.theme === "light" ? 0.1 : 0.12),
      ) < 1e-6,
    JSON.stringify(metrics.groundShadow),
  );
  check(
    `${label}: 点阵画布不套 mask`,
    metrics.canvasMask !== null &&
      (metrics.canvasMask.maskImage === "none" ||
        metrics.canvasMask.maskImage === "") &&
      (metrics.canvasMask.webkitMaskImage === "none" ||
        metrics.canvasMask.webkitMaskImage === ""),
    JSON.stringify(metrics.canvasMask),
  );
}

/**
 * 页头与服务器列表共用同一套 4 列栅格。
 *
 * - KPI 卡片占 3 列 + 2 个 gap，再向右多占 56px（`lg:-mr-14`），
 *   与地球重叠 40px；右缘 = 第 3 张服务器卡右缘 + 56；
 * - 地球占最后 1 列、定尺 240×240 居中（≥lg 页头 240px），不套卡片材质；
 * - 卡片随栅格行拉伸到与地球同高，地区堆叠条用 mt-auto 贴在卡片底部，
 *   卡片下方只保留 Status.tsx 的 mt-4（16px）到工具栏。
 */
/**
 * 提示按钮的几何（重做后）：`?` 从球右下角搬到「地区分布」第一行行末。
 *
 * 24px 圆形 ghost 按钮，右缘与地区分布行右缘对齐（≤1px），上下落在标题 /
 * 图例同一行里（不再压在地球点阵上），也不越出卡片内容区；390 同样 24px。
 */
function assertHintRow(label, metrics) {
  const hint = metrics.hint.rect;
  const row = metrics.regionRow;
  const header = metrics.regionHeader;
  const labels = metrics.regionLabelRow;
  const compact = (metrics.viewport?.width ?? 0) < 640;
  check(
    `${label}: \`?\` 是 24×24 圆形按钮（button ${hint?.width}×${hint?.height}）`,
    hint !== null &&
      Math.abs(hint.width - HINT_SIZE) <= 0.5 &&
      Math.abs(hint.height - HINT_SIZE) <= 0.5 &&
      Number.parseFloat(metrics.hint.borderRadius) >= HINT_SIZE / 2 - 0.5,
    JSON.stringify({
      rect: hint,
      borderRadius: metrics.hint.borderRadius,
    }),
  );
  check(
    `${label}: \`?\` 在地区分布第一行行末（右缘 ${hint?.right} / 行右缘 ${row?.right}）`,
    hint !== null &&
      row !== null &&
      header !== null &&
      Math.abs(hint.right - row.right) <= 1 &&
      // 按钮 24px、标题行 16px：`-my-1` 让它上下各探出 4px，只要求与首行居中对齐。
      Math.abs(hint.top + hint.height / 2 - (header.top + 8)) <= 3 &&
      hint.bottom <= row.bottom + 0.5 &&
      hint.left >= header.left &&
      (labels === null || hint.left >= labels.right - 0.5),
    JSON.stringify({ hint, row, header, labels }),
  );
  check(
    `${label}: \`?\` 不再压在地球上（球框 ${metrics.frame?.left},${metrics.frame?.top}）`,
    hint !== null &&
      metrics.frame !== null &&
      (hint.right <= metrics.frame.left + 0.5 ||
        hint.bottom <= metrics.frame.top + 0.5),
    JSON.stringify({ hint, frame: metrics.frame }),
  );
  check(
    `${label}: \`?\` 是 muted 图标、初始无底色`,
    metrics.hint.color === metrics.mutedForeground &&
      metrics.hint.backgroundColor === "rgba(0, 0, 0, 0)" &&
      metrics.hint.icon !== null &&
      Math.abs(metrics.hint.icon.width - 14) <= 0.5 &&
      Math.abs(metrics.hint.icon.height - 14) <= 0.5,
    JSON.stringify({
      color: metrics.hint.color,
      backgroundColor: metrics.hint.backgroundColor,
      icon: metrics.hint.icon,
      muted: metrics.mutedForeground,
    }),
  );
  check(
    `${label}: 提示标记属于地区分布行（data-globe-hint-placement=region-row）`,
    metrics.hint.placement === "region-row",
    String(metrics.hint.placement),
  );
  check(
    `${label}: \`?\` 不越出卡片内容区 / 视口`,
    hint !== null &&
      metrics.card !== null &&
      metrics.cardPaddingLeft !== null &&
      metrics.cardPaddingRight !== null &&
      hint.right <= metrics.card.right - metrics.cardPaddingRight + 0.5 &&
      hint.left >= metrics.card.left + metrics.cardPaddingLeft - 0.5 &&
      hint.left >= 0 &&
      hint.top >= 0,
    JSON.stringify({
      hint,
      card: metrics.card,
      padding: [metrics.cardPaddingLeft, metrics.cardPaddingRight],
      compact,
    }),
  );
}

function assertWideLayout(label, metrics) {
  const tracks = parseTracks(metrics.heroGrid?.gridTemplateColumns);
  const gap = Number.parseFloat(metrics.heroGrid?.columnGap ?? "0");
  const serverTracks = parseTracks(metrics.serverGridColumns);
  const serverGap = Number.parseFloat(metrics.serverGridGap ?? "0");
  check(
    `${label}: 页头与列表同为 4 列栅格`,
    tracks.length === 4 &&
      serverTracks.length === 4 &&
      Math.abs(gap - serverGap) <= 0.1,
    JSON.stringify({ hero: metrics.heroGrid, server: metrics.serverGridColumns }),
  );
  const expectedCardWidth =
    tracks.length === 4
      ? tracks[0] + tracks[1] + tracks[2] + gap * 2 + CARD_EXTEND_PX
      : 0;
  check(
    `${label}: KPI 卡片占 3 列（${expectedCardWidth.toFixed(1)}px）`,
    metrics.card !== null &&
      Math.abs(metrics.card.width - expectedCardWidth) <= 1,
    JSON.stringify({ card: metrics.card, tracks, gap }),
  );
  check(
    `${label}: 第 3 张服务器卡存在`,
    metrics.serverCards.length >= 3 && metrics.serverCards[2] !== null,
    JSON.stringify(metrics.serverCards.length),
  );
  const thirdCardRight = metrics.serverCards[2]?.right ?? null;
  check(
    `${label}: 卡片右缘 = 第 3 张服务器卡右缘 + ${CARD_EXTEND_PX}px（≤1px）`,
    metrics.card !== null &&
      thirdCardRight !== null &&
      Math.abs(
        metrics.card.right - thirdCardRight - CARD_EXTEND_PX,
      ) <= 1,
    JSON.stringify({
      cardRight: metrics.card?.right,
      thirdServerCardRight: thirdCardRight,
      delta:
        metrics.card && thirdCardRight !== null
          ? Number((metrics.card.right - thirdCardRight).toFixed(2))
          : null,
    }),
  );
  const lastTrack = tracks[3] ?? 0;
  const lastTrackCenter = metrics.hero.right - lastTrack / 2;
  check(
    `${label}: 地球定尺 240×240（误差 ≤1px）`,
    metrics.disc !== null &&
      Math.abs(metrics.disc.width - GLOBE_1440) <= 1 &&
      Math.abs(metrics.disc.height - GLOBE_1440) <= 1,
    JSON.stringify({ disc: metrics.disc, expected: GLOBE_1440 }),
  );
  check(
    `${label}: 地球在最后一列（${lastTrack.toFixed(1)}px）水平居中`,
    metrics.frame !== null &&
      Math.abs((metrics.frame.left + metrics.frame.right) / 2 - lastTrackCenter) <=
        1 &&
      Math.abs((metrics.disc.left + metrics.disc.right) / 2 - lastTrackCenter) <=
        1 &&
      metrics.frame.left >= lastTrackCenter - lastTrack / 2 - 1 &&
      metrics.frame.right <= metrics.hero.right + 1,
    JSON.stringify({
      track: lastTrack,
      trackCenter: lastTrackCenter,
      frame: metrics.frame,
      hero: metrics.hero,
    }),
  );
  check(
    `${label}: 页头高度 = 地球 ${HERO_MAX_HEIGHT}px（实测 ${metrics.hero?.height}px）`,
    metrics.hero !== null &&
      metrics.card !== null &&
      Math.abs(metrics.hero.height - HERO_MAX_HEIGHT) <= BOTTOM_TOLERANCE &&
      Math.abs(metrics.card.height - HERO_MAX_HEIGHT) <= BOTTOM_TOLERANCE,
    JSON.stringify({
      hero: metrics.hero,
      card: metrics.card,
      limit: HERO_MAX_HEIGHT,
    }),
  );
  check(
    `${label}: 卡片底边 = 地球底边 = 页头底边（≤${BOTTOM_TOLERANCE}px，左侧不再留缺口）`,
    metrics.card !== null &&
      metrics.frame !== null &&
      metrics.hero !== null &&
      Math.abs(metrics.card.bottom - metrics.frame.bottom) <= BOTTOM_TOLERANCE &&
      Math.abs(metrics.frame.bottom - metrics.hero.bottom) <= BOTTOM_TOLERANCE,
    JSON.stringify({
      cardBottom: metrics.card?.bottom,
      globeBottom: metrics.frame?.bottom,
      heroBottom: metrics.hero?.bottom,
      delta:
        metrics.card && metrics.frame
          ? Number((metrics.card.bottom - metrics.frame.bottom).toFixed(2))
          : null,
    }),
  );
  check(
    `${label}: 工具栏 top = 卡片 bottom + ${TOOLBAR_GAP}px（±1）`,
    metrics.card !== null &&
      metrics.toolbar !== null &&
      Math.abs(metrics.toolbar.top - metrics.card.bottom - TOOLBAR_GAP) <= 1,
    JSON.stringify({
      toolbarTop: metrics.toolbar?.top,
      cardBottom: metrics.card?.bottom,
      gap:
        metrics.toolbar && metrics.card
          ? Number((metrics.toolbar.top - metrics.card.bottom).toFixed(2))
          : null,
    }),
  );
  check(
    `${label}: 球区靠右对齐、卡片向右与地球重叠 ${CARD_OVERLAP_PX}px`,
    metrics.stage !== null &&
      metrics.hero !== null &&
      metrics.card !== null &&
      Math.abs(metrics.stage.right - metrics.hero.right) <= 1 &&
      Math.abs(metrics.stage.width - tracks[3]) <= 1 &&
      Math.abs(metrics.stage.left - (metrics.card.right - CARD_OVERLAP_PX)) <=
        1 &&
      metrics.card.right - metrics.stage.left >= 32 &&
      metrics.card.right - metrics.stage.left <= 48,
    JSON.stringify({
      stage: metrics.stage,
      hero: metrics.hero,
      card: metrics.card,
      overlap:
        metrics.card && metrics.stage
          ? Number((metrics.card.right - metrics.stage.left).toFixed(2))
          : null,
    }),
  );
  check(
    `${label}: 地球区域没有卡片材质（无底色 / 边框 / 环 / 影）`,
    [metrics.stageSurface, metrics.frameSurface].every(
      (surface) =>
        surface !== null &&
        surface.backgroundColor === "rgba(0, 0, 0, 0)" &&
        surface.backgroundImage === "none" &&
        [
          surface.borderTopWidth,
          surface.borderRightWidth,
          surface.borderBottomWidth,
          surface.borderLeftWidth,
        ].every((width) => width === "0px") &&
        surface.boxShadow === "none",
    ),
    JSON.stringify({
      stage: metrics.stageSurface,
      frame: metrics.frameSurface,
    }),
  );
  const sparklineTops = metrics.sparklines.map((line) => line.top);
  const sparklineBottoms = metrics.sparklines.map((line) => line.bottom);
  check(
    `${label}: 四张面积图 top 差 ≤1px、bottom 差 ≤1px`,
    sparklineTops.length === 4 &&
      Math.max(...sparklineTops) - Math.min(...sparklineTops) <= 1 &&
      Math.max(...sparklineBottoms) - Math.min(...sparklineBottoms) <= 1,
    JSON.stringify({ sparklineTops, sparklineBottoms }),
  );
  check(
    `${label}: 卡片高度 = 地球 ${metrics.disc?.height}px 且 = ${HERO_MAX_HEIGHT}px`,
    metrics.card !== null &&
      metrics.disc !== null &&
      Math.abs(metrics.card.height - metrics.disc.height) <= BOTTOM_TOLERANCE &&
      Math.abs(metrics.card.height - HERO_MAX_HEIGHT) <= BOTTOM_TOLERANCE,
    JSON.stringify({
      cardHeight: metrics.card?.height,
      discHeight: metrics.disc?.height,
    }),
  );
  check(
    `${label}: 最高负载与状态行同一行、右对齐`,
    metrics.busiest !== null &&
      metrics.headline?.rect !== null &&
      metrics.headline !== null &&
      metrics.headline.verdict.rect !== null &&
      metrics.busiest.left >= metrics.headline.verdict.rect.right - 0.5 &&
      metrics.busiest.top < metrics.headline.rect.bottom - 0.5 &&
      metrics.busiest.bottom > metrics.headline.rect.top + 0.5,
    JSON.stringify({
      busiest: metrics.busiest,
      headline: metrics.headline?.rect,
    }),
  );
  assertSectionGaps(label, metrics);
  check(
    `${label}: 四列 KPI 铺满卡片内容宽度（前三列等分，流量列 1.18 倍）`,
    metrics.kpiColumns.length === 4 &&
      metrics.card !== null &&
      metrics.cardPaddingLeft !== null &&
      metrics.cardPaddingRight !== null &&
      (() => {
        const widths = metrics.kpiColumns.map((column) => column.width);
        const [first, second, third, traffic] = widths;
        return (
          Math.abs(first - second) <= 2 &&
          Math.abs(second - third) <= 2 &&
          Math.abs(traffic / first - 1.18) <= 0.03 &&
          Math.abs(
            metrics.kpiColumns[0].left -
              (metrics.card.left + metrics.cardPaddingLeft),
          ) <= 2 &&
          Math.abs(
            metrics.kpiColumns[3].right -
              (metrics.card.right - metrics.cardPaddingRight),
          ) <= 2 &&
          Math.abs(
            metrics.kpiColumns[3].left -
              metrics.kpiColumns[2].right -
              40,
          ) <= 1.5
        );
      })(),
    JSON.stringify({
      widths: metrics.kpiColumns.map((column) => column.width),
      gaps: metrics.kpiColumns
        .slice(1)
        .map((column, index) =>
          Number((column.left - metrics.kpiColumns[index].right).toFixed(2)),
        ),
      card: metrics.card,
      cardPaddingLeft: metrics.cardPaddingLeft,
      cardPaddingRight: metrics.cardPaddingRight,
      firstLeft: metrics.kpiColumns[0]?.left,
      lastRight: metrics.kpiColumns[3]?.right,
    }),
  );
  assertHintRow(label, metrics);
}

function assertNarrowLayout(label, metrics) {
  check(
    `${label}: <lg 地球在 KPI 卡片下方（卡片不拉伸到球高，保持自然高度）`,
    metrics.card !== null &&
      metrics.stage !== null &&
      metrics.stage.top >= metrics.card.bottom + 15,
    JSON.stringify({ card: metrics.card, stage: metrics.stage }),
  );
  check(
    `${label}: 工具栏 top = 页头 bottom + ${TOOLBAR_GAP}px（±1）`,
    metrics.hero !== null &&
      metrics.toolbar !== null &&
      Math.abs(metrics.toolbar.top - metrics.hero.bottom - TOOLBAR_GAP) <= 1,
    JSON.stringify({
      toolbarTop: metrics.toolbar?.top,
      heroBottom: metrics.hero?.bottom,
      gap:
        metrics.toolbar && metrics.hero
          ? Number((metrics.toolbar.top - metrics.hero.bottom).toFixed(2))
          : null,
    }),
  );
  check(
    `${label}: 390 地球 200px`,
    metrics.disc !== null &&
      Math.abs(metrics.disc.width - GLOBE_NARROW) <= 1 &&
      Math.abs(metrics.disc.height - GLOBE_NARROW) <= 1,
    JSON.stringify(metrics.disc),
  );
  check(
    `${label}: <lg KPI 卡片满宽、地球水平居中`,
    metrics.card !== null &&
      metrics.hero !== null &&
      metrics.frame !== null &&
      Math.abs(metrics.card.width - metrics.hero.width) <= 1 &&
      Math.abs(
        (metrics.stage.left + metrics.stage.right) / 2 -
          (metrics.hero.left + metrics.hero.right) / 2,
      ) <= 1 &&
      Math.abs(
        (metrics.frame.left + metrics.frame.right) / 2 -
          (metrics.hero.left + metrics.hero.right) / 2,
      ) <= 1,
    JSON.stringify({
      card: metrics.card,
      hero: metrics.hero,
      stage: metrics.stage,
      frame: metrics.frame,
    }),
  );
  assertHintRow(label, metrics);
  assertSectionGaps(label, metrics);
  check(
    `${label}: 迷你图保持 20px 高`,
    metrics.sparklines.every((line) => Math.abs(line.height - 20) <= 0.5),
    JSON.stringify(metrics.sparklines.map((line) => line.height)),
  );
}

/** 用节点质心 + 正交投影算出某个国家在页面上的 client 坐标。 */
function projectNode(country, disc, rotationDegrees) {
  const node = NODES.find((item) => item.country === country);
  if (!node) throw new Error(`fixture has no ${country}`);
  const point = projectGlobePoint(
    node.lon,
    node.lat,
    (rotationDegrees * Math.PI) / 180,
  );
  const radius = Math.min(disc.width, disc.height) / 2 - 1;
  const offset = globeDiscOffset(point, radius);
  if (!offset) throw new Error(`${country} is on the far side`);
  return {
    country,
    status: node.status,
    total: node.total,
    online: node.online,
    offline: node.offline,
    topNames: node.topNames,
    globeRadius: radius,
    nodeRadius: globeNodeMarkerRadius(node.total),
    x: disc.left + disc.width / 2 + offset.x,
    y: disc.top + disc.height / 2 + offset.y,
    z: point.z,
  };
}

/**
 * 画布像素取样：国家圆点中心的颜色必须是状态色，圆的直径随台数变大。
 * 读取的是 canvas 原始像素（CSS 遮罩不影响），因此不受球缘渐隐干扰。
 */
async function sampleCanvas(page, targets) {
  return page.evaluate((positions) => {
    const canvas = document.querySelector("[data-globe-canvas]");
    if (!(canvas instanceof HTMLCanvasElement)) return null;
    const ctx = canvas.getContext("2d");
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;

    const resolveVar = (name) => {
      const probe = document.createElement("div");
      probe.style.color = `var(${name})`;
      probe.style.position = "absolute";
      probe.style.pointerEvents = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      const tile = document.createElement("canvas");
      tile.width = 1;
      tile.height = 1;
      const tileCtx = tile.getContext("2d");
      tileCtx.fillStyle = color;
      tileCtx.fillRect(0, 0, 1, 1);
      const data = tileCtx.getImageData(0, 0, 1, 1).data;
      return [data[0], data[1], data[2], data[3]];
    };

    // 新标记：白底细边。在线灰边、异常红边、离线红实心；圆面本身是
    // markerFill，靠近球缘会被压扁 / 缩小，所以取样仍按外接框量直径。
    const palette = {
      fill: resolveVar("--globe-marker-fill"),
      stroke: resolveVar("--globe-marker-stroke"),
      abnormal: resolveVar("--globe-marker-abnormal"),
      offline: resolveVar("--globe-offline"),
    };

    const pixel = (px, py) => [...ctx.getImageData(px, py, 1, 1).data];
    const same = (data, rgb) =>
      data[3] > 180 &&
      Math.abs(data[0] - rgb[0]) <= 10 &&
      Math.abs(data[1] - rgb[1]) <= 10 &&
      Math.abs(data[2] - rgb[2]) <= 10;

    const samples = positions.map((position) => {
      const px = Math.round((position.x - rect.left) * scaleX);
      const py = Math.round((position.y - rect.top) * scaleY);
      const ring =
        position.status === "offline"
          ? palette.offline
          : position.status === "partial"
            ? palette.abnormal
            : palette.stroke;
      let minX = null;
      let maxX = null;
      let minY = null;
      let maxY = null;
      const reach = Math.ceil(position.radius * scaleX) + 3;
      for (let dy = -reach; dy <= reach; dy += 1) {
        for (let dx = -reach; dx <= reach; dx += 1) {
          if (!same(pixel(px + dx, py + dy), ring)) continue;
          minX = minX === null ? px + dx : Math.min(minX, px + dx);
          maxX = maxX === null ? px + dx : Math.max(maxX, px + dx);
          minY = minY === null ? py + dy : Math.min(minY, py + dy);
          maxY = maxY === null ? py + dy : Math.max(maxY, py + dy);
        }
      }
      // 数字写在圆心，避免采到字；取 0.62r 的环内白底 / 红色实心。
      const midOffset = Math.round(position.radius * scaleX * 0.62);
      return {
        country: position.country,
        status: position.status,
        nominalRadius: position.radius,
        pixel: pixel(px, py),
        midPixel: pixel(px + midOffset, py),
        expected: position.status === "offline" ? palette.offline : palette.fill,
        ring,
        diameter:
          minX === null || maxX === null || minY === null || maxY === null
            ? 0
            : Math.max(maxX - minX, maxY - minY) + 1,
      };
    });

    return { palette, samples };
  }, targets);
}

async function hoverNode(page, target) {
  await page.mouse.move(target.x, target.y);
  await page.waitForFunction(
    (country) =>
      document
        .querySelector("[data-node-globe]")
        ?.getAttribute("data-globe-hovered") === country,
    target.country,
    { timeout: 5_000 },
  );
  await page.waitForSelector("[data-globe-tooltip]", { timeout: 5_000 });
  await page.waitForTimeout(120);
}

/**
 * 悬停/聚焦「?」：tooltip 必须展开为完整的双语图例，而不是常驻在页面里。
 * tooltip 走 Radix Portal，所以截图用整页 / 视口，不能用 hero 局部截图。
 */
async function checkHintTooltip(
  page,
  label,
  expectedText,
  expectedLegends,
  shotName,
) {
  // 先回到页顶：地球绝对定位会向上溢出卡片，滚动后「?」可能被吸顶导航盖住。
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(120);
  const trigger = page.locator('[data-slot="hero-region-hint"]');
  await trigger.hover();
  // 行内的地区明细 tooltip 也在同一个容器里：只认带说明文案的那一个。
  await page.waitForSelector(
    '[data-slot="tooltip-content"] [data-globe-hint-text]',
    { timeout: 5_000 },
  );
  await page.waitForTimeout(220);
  const tip = await page.evaluate(() => {
    const element = [...document.querySelectorAll('[data-slot="tooltip-content"]')].find(
      (node) => node.querySelector("[data-globe-hint-text]") !== null,
    );
    if (!element) return null;
    const resolveVar = (name) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      probe.style.position = "absolute";
      probe.style.pointerEvents = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const toRgb = (css) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b];
    };
    const luminance = ([r, g, b]) => {
      const channel = (value) => {
        const normalized = value / 255;
        return normalized <= 0.03928
          ? normalized / 12.92
          : ((normalized + 0.055) / 1.055) ** 2.4;
      };
      return (
        0.2126 * channel(r) +
        0.7152 * channel(g) +
        0.0722 * channel(b)
      );
    };
    const contrast = (a, b) => {
      const high = Math.max(luminance(a), luminance(b));
      const low = Math.min(luminance(a), luminance(b));
      return Number(((high + 0.05) / (low + 0.05)).toFixed(2));
    };
    const style = getComputedStyle(element);
    const background = toRgb(style.backgroundColor);
    const arrow = element.querySelector("svg");
    const arrowStyle = arrow ? getComputedStyle(arrow) : null;
    const directText = [...element.querySelectorAll("*")].filter((node) =>
      [...node.childNodes].some(
        (child) =>
          child.nodeType === Node.TEXT_NODE && child.textContent.trim() !== "",
      ),
    );
    const contrasts = directText.map((node) => ({
      text: node.textContent.trim().slice(0, 80),
      color: getComputedStyle(node).color,
      ratio: contrast(background, toRgb(getComputedStyle(node).color)),
    }));
    return {
      hint: element.querySelector("[data-globe-hint-text]")?.textContent ?? null,
      legends: [...element.querySelectorAll("[data-globe-legend]")].map(
        (line) => {
          const mark = line.firstElementChild;
          const markStyle = mark ? getComputedStyle(mark) : null;
          return {
            status: line.getAttribute("data-globe-legend"),
            shape: line.getAttribute("data-globe-legend-shape"),
            text: line.textContent,
            color: getComputedStyle(line).color,
            markBackground: markStyle?.backgroundColor ?? null,
            markBorder: markStyle?.borderTopColor ?? null,
            markWidth: markStyle?.width ?? null,
            markHeight: markStyle?.height ?? null,
          };
        },
      ),
      palette: {
        primary: resolveVar("--primary"),
        fill: resolveVar("--globe-marker-fill"),
        stroke: resolveVar("--globe-marker-stroke"),
        abnormal: resolveVar("--globe-marker-abnormal"),
        offline: resolveVar("--globe-offline"),
      },
      regionStatusColors: (() => {
        const read = (className) => {
          const probe = document.createElement("span");
          probe.className = className;
          probe.style.pointerEvents = "none";
          document.body.appendChild(probe);
          const color = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return color;
        };
        return {
          online: read("bg-success"),
          partial: read("bg-warning"),
          offline: read("bg-destructive"),
        };
      })(),
      text: element.textContent,
      fontSize: getComputedStyle(element).fontSize,
      rect: element.getBoundingClientRect().toJSON(),
      surface: {
        theme: document.documentElement.dataset.theme ?? null,
        background,
        luminance: Number(luminance(background).toFixed(4)),
        borderTopWidth: style.borderTopWidth,
        borderColor: style.borderTopColor,
        boxShadow: style.boxShadow,
        color: style.color,
        arrow: {
          background: arrowStyle ? toRgb(arrowStyle.backgroundColor) : null,
          fill: arrowStyle ? toRgb(arrowStyle.fill) : null,
        },
        contrasts,
        minContrast:
          contrasts.length > 0
            ? Math.min(...contrasts.map((item) => item.ratio))
            : null,
      },
    };
  });
  report.metrics[`${label}-hint-tooltip`] = tip;
  check(
    `${label}: 地区分布行末提示 tooltip 第一行 = hero.globeHint`,
    tip?.hint === expectedText,
    JSON.stringify({ hint: tip?.hint, expected: expectedText }),
  );
  check(
    `${label}: 图例三行 = 实心在线 / 空心降级 / 红点离线`,
    ["online", "partial", "offline"].every(
      (status) =>
        tip?.legends?.find((line) => line.status === status)?.text ===
        expectedLegends[status],
    ),
    JSON.stringify(tip?.legends),
  );
  check(
    `${label}: 图例形状 = white / red-ring / solid`,
    tip?.legends?.find((line) => line.status === "online")?.shape === "white" &&
      tip?.legends?.find((line) => line.status === "partial")?.shape ===
        "red-ring" &&
      tip?.legends?.find((line) => line.status === "offline")?.shape === "solid",
    JSON.stringify(tip?.legends?.map((line) => [line.status, line.shape])),
  );
  check(
    `${label}: 图例标记颜色 = 白底灰边 / 白底红边 / 红色实心`,
    tip?.legends?.find((line) => line.status === "online")?.markBackground ===
      tip.palette.fill &&
      tip?.legends?.find((line) => line.status === "online")?.markBorder ===
        tip.palette.stroke &&
      tip?.legends?.find((line) => line.status === "partial")?.markBorder ===
        tip.palette.abnormal &&
      tip?.legends?.find((line) => line.status === "offline")?.markBackground ===
        tip.palette.offline,
    JSON.stringify({
      legends: tip?.legends,
      palette: tip?.palette,
    }),
  );
  check(
    `${label}: 地区分布行末提示 tooltip 12px`,
    tip?.fontSize === "12px",
    String(tip?.fontSize),
  );
  const surface = tip?.surface;
  if (label.includes("light")) {
    check(
      `${label}: 亮色 tooltip 是浅色卡片底（背景亮度 ${surface?.luminance} > 0.8）`,
      typeof surface?.luminance === "number" && surface.luminance > 0.8,
      JSON.stringify(surface),
    );
  } else {
    check(
      `${label}: 暗色 tooltip 仍是深色底（背景亮度 ${surface?.luminance} < 0.2）`,
      typeof surface?.luminance === "number" && surface.luminance < 0.2,
      JSON.stringify(surface),
    );
  }
  check(
    `${label}: tooltip 文字对 popover 底 ≥4.5:1（最低 ${surface?.minContrast}）`,
    typeof surface?.minContrast === "number" && surface.minContrast >= 4.5,
    JSON.stringify(surface?.contrasts),
  );
  check(
    `${label}: tooltip 箭头与卡片同底色（bg-popover / fill-popover）`,
    surface?.arrow.background !== null &&
      surface?.arrow.fill !== null &&
      surface.arrow.background.join() === surface.background.join() &&
      surface.arrow.fill.join() === surface.background.join(),
    JSON.stringify(surface?.arrow),
  );
  const viewport = page.viewportSize();
  check(
    `${label}: tooltip 完整落在视口内（left ${tip?.rect.left?.toFixed(1)} ≥ 0，right ${tip?.rect.right?.toFixed(1)} ≤ ${viewport?.width}）`,
    tip?.rect.left >= -0.5 &&
      tip?.rect.right <= (viewport?.width ?? 0) + 0.5 &&
      tip?.rect.top >= -0.5 &&
      tip?.rect.bottom <= (viewport?.height ?? 0) + 0.5,
    JSON.stringify({ rect: tip?.rect, viewport }),
  );
  check(
    `${label}: tooltip 有 1px border-border 与 shadow-sm`,
    surface?.borderTopWidth === "1px" &&
      typeof surface.boxShadow === "string" &&
      surface.boxShadow !== "none",
    JSON.stringify({
      borderTopWidth: surface?.borderTopWidth,
      borderColor: surface?.borderColor,
      boxShadow: surface?.boxShadow,
    }),
  );
  if (shotName) await capture(page, shotName);
  // 收起，避免污染后续截图。
  await page.mouse.move(5, 5);
  await page.waitForTimeout(300);
  // 键盘用户同样能展开：聚焦地区分布行末的提示即可（Radix Tooltip）。
  await trigger.focus();
  const openedOnFocus = await page
    .waitForSelector('[data-slot="tooltip-content"] [data-globe-hint-text]', {
      timeout: 3_000,
    })
    .then(() => true)
    .catch(() => false);
  check(`${label}: 地区分布行末提示键盘聚焦也展开 tooltip`, openedOnFocus);
  await page.keyboard.press("Escape");
  // `?` 现在属于地区分布这一行：它聚焦时组件会抑制地区明细 tooltip。
  // 收起后必须把焦点 / 指针都移开，否则后面的段悬停不会展开明细。
  await trigger.evaluate((element) => element.blur());
  await page.mouse.move(5, 5);
  await page.waitForTimeout(250);
}

/** 筛选 Tab 的可见数字（在线 / 异常 / 离线 / 全部）。 */
function filterTabCounts(metrics) {
  return Object.fromEntries(
    (metrics.filterCounts ?? []).map((button) => [
      button.label,
      Number((button.text ?? "").match(/(\d+)\s*$/)?.[1] ?? NaN),
    ]),
  );
}

/**
 * 顶部状态行的结构与口径（重做后）：
 * `定性标签（图标 + 一句话） → 在线 / 降级 / 离线` 三个台数。
 *
 * - 数字与筛选 Tab 完全一致；
 * - 三项计数**常驻（含 0）**：比例条删除后，数字本身承担「8 : 2 : 5」的读法；
 * - 不再有胶囊外壳、分隔线、状态点，也没有在线占比比例条；
 * - 低可用率不再进这一行：它只是「24h 可用率」数值右侧的同行副标，
 *   仅在 `lowAvailability > 0` 时出现。
 */
function assertHeadlineCounts(label, metrics) {
  const stats = metrics.headlineStats;
  const headline = metrics.headline;
  const tabCounts = filterTabCounts(metrics);
  const counts = headline?.counts ?? [];
  const byKind = Object.fromEntries(counts.map((item) => [item.kind, item]));

  check(
    `${label}: 顶部数字 = 筛选 Tab 数字（在线/异常/离线/总数）`,
    stats !== null &&
      stats.online === tabCounts["在线"] &&
      stats.abnormal === tabCounts["异常"] &&
      stats.offline === tabCounts["离线"] &&
      stats.total === tabCounts["全部"] &&
      byKind.online?.value === tabCounts["在线"] &&
      byKind.offline?.value === tabCounts["离线"] &&
      byKind.abnormal?.value === tabCounts["异常"],
    JSON.stringify({ stats, tabCounts, counts }),
  );
  check(
    `${label}: 状态行 = 定性标签 → 计数（无分隔线 / 无比例条）`,
    headline !== null &&
      headline.order.length === 2 &&
      headline.order[0] === "verdict" &&
      headline.order[1] === "counts" &&
      headline.separators === 0 &&
      headline.ratioBar === 0 &&
      headline.ratioSegments === 0,
    JSON.stringify({
      order: headline?.order,
      separators: headline?.separators,
      ratioBar: headline?.ratioBar,
      ratioSegments: headline?.ratioSegments,
    }),
  );
  check(
    `${label}: 计数顺序 = 在线 → 降级 → 离线（三项常驻，含 0）`,
    stats !== null &&
      counts.length === 3 &&
      counts[0]?.kind === "online" &&
      counts[1]?.kind === "abnormal" &&
      counts[2]?.kind === "offline" &&
      counts.every((item) => Number.isFinite(item.value)),
    JSON.stringify(counts.map((item) => [item.kind, item.value, item.text])),
  );
  check(
    `${label}: 0 台计数常驻（不因 0 隐藏，比例条删除后靠数字读比例）`,
    stats !== null &&
      (stats.abnormal === 0
        ? byKind.abnormal?.value === 0 &&
          byKind.abnormal.text.includes("降级") &&
          byKind.abnormal.rect.width > 0
        : byKind.abnormal?.value === stats.abnormal &&
          byKind.abnormal.text.includes("降级")),
    JSON.stringify({
      abnormal: stats?.abnormal,
      item: byKind.abnormal ?? null,
    }),
  );
  check(
    `${label}: 计数数字 semibold、标签 muted，圆点用对应 fill token`,
    counts.length > 0 &&
      counts.every(
        (item) =>
          Number(item.numberFontWeight) >= 600 &&
          item.labelColor === metrics.mutedForeground &&
          item.dot ===
            metrics.regionStatusColors?.[
              item.kind === "abnormal" ? "partial" : item.kind
            ],
      ),
    JSON.stringify(
      counts.map((item) => ({
        kind: item.kind,
        numberFontWeight: item.numberFontWeight,
        labelColor: item.labelColor,
        dot: item.dot,
        expected:
          metrics.regionStatusColors?.[
            item.kind === "abnormal" ? "partial" : item.kind
          ],
      })),
    ),
  );
  const tone =
    stats?.verdict === "all-online"
      ? metrics.palette?.online
      : stats?.verdict === "all-offline"
        ? metrics.palette?.offline
        : metrics.palette?.partial;
  check(
    `${label}: 定性标签 = 13px semibold + 图标 + 按结论取色（${stats?.verdict}）`,
    headline !== null &&
      headline.verdict.text.length > 0 &&
      Number(headline.verdict.fontWeight) >= 600 &&
      headline.verdict.fontSize === "13px" &&
      headline.verdict.icon !== null &&
      headline.verdict.icon.width >= 13 &&
      headline.verdict.color === tone &&
      headline.verdict.backgroundColor !== "rgba(0, 0, 0, 0)" &&
      headline.verdict.borderRadius !== "0px",
    JSON.stringify({
      verdict: headline?.verdict,
      tone,
      palette: metrics.palette,
    }),
  );
  const low = headline?.lowAvailability ?? null;
  check(
    `${label}: 低可用率副标条件 = lowAvailability > 0（在可用率数值右侧）`,
    stats !== null &&
      (stats.lowAvailability > 0
        ? low !== null &&
          low.count === stats.lowAvailability &&
          (low.text ?? "").includes(String(stats.lowAvailability)) &&
          low.fontSize === "11px" &&
          low.color === metrics.mutedForeground &&
          low.dot === metrics.regionStatusColors?.partial &&
          low.inUptimeColumn === true &&
          !(headline?.text ?? "").includes("可用率偏低")
        : low === null && !(headline?.text ?? "").includes("可用率偏低")),
    JSON.stringify({
      lowAvailability: stats?.lowAvailability,
      low,
      headlineText: headline?.text,
    }),
  );
  check(
    `${label}: 低可用率与可用率数字同一基线（不另起一行）`,
    low === null ||
      (metrics.viewport.width < 640
        ? low.rect.left >= (low.valueRect?.left ?? 0) - 0.5
        : low.sameRowAsValue === true),
    JSON.stringify({
      low: low?.rect,
      value: low?.valueRect,
      sameRowAsValue: low?.sameRowAsValue,
      width: metrics.viewport.width,
    }),
  );
  // 全部离线没有「最忙节点」，footer 换成 muted 提示，不能把 badge 当必填。
  if ((stats?.online ?? 0) + (stats?.abnormal ?? 0) === 0) {
    check(
      `${label}: 全部离线时不显示最忙节点 badge`,
      metrics.busiest === null,
      JSON.stringify(metrics.busiest),
    );
    return;
  }
  check(
    `${label}: 最忙节点 badge = CpuIcon + 最高负载 + 名称 + (load)`,
    metrics.busiest !== null &&
      metrics.busiest.icon !== null &&
      (metrics.busiest.text ?? "").includes("最高负载") &&
      metrics.busiest.name !== null &&
      (metrics.busiest.text ?? "").includes(metrics.busiest.name) &&
      metrics.busiest.load !== null &&
      metrics.busiest.load.text === `(${metrics.busiest.loadValue})` &&
      metrics.busiest.borderRadius === "6px" &&
      metrics.busiest.fontSize === "11px" &&
      metrics.busiest.load.color === metrics.palette?.partial,
    JSON.stringify(metrics.busiest),
  );
}

/**
 * 大洲堆叠条：每段宽度 = 节点占比 / 品牌色阶 / 图例 tags 在条上方 / 不溢出。
 *
 * 段与段之间用 1px 透明右边框实现视觉间隙；`getBoundingClientRect` 量到的
 * 元素宽度仍严格等于节点占比（误差 ≤1%），所以这里直接按宽度判定。
 * 图例 tags 在条上方、宽度由内容决定（不再按段宽对齐）；390 换行但不压条。
 */
function assertRegionBar(label, metrics) {
  const expected = SEGMENTS;
  const narrow = metrics.viewport.width < 640;
  check(
    `${label}: 堆叠条每段对应一个大洲（共 ${metrics.segments.length} 段）`,
    metrics.segments.length === expected.length &&
      metrics.segments.every(
        (segment, index) =>
          segment.continent === expected[index]?.group.continent,
      ),
    JSON.stringify({
      rendered: metrics.segments.map((segment) => segment.continent),
      expected: expected.map((segment) => segment.group.continent),
    }),
  );
  check(
    `${label}: 段按节点数降序，在线/总数与聚合一致`,
    metrics.segments.every((segment, index) => {
      const group = expected[index]?.group;
      return (
        group !== undefined &&
        segment.total === group.total &&
        segment.online === group.online &&
        typeof segment.ariaLabel === "string" &&
        segment.ariaLabel.includes(`${group.online}`) &&
        segment.ariaLabel.includes(`${group.total}`)
      );
    }),
    JSON.stringify(
      metrics.segments.map((segment) => [
        segment.continent,
        segment.total,
        segment.online,
      ]),
    ),
  );
  check(
    `${label}: 段宽比例 = 节点占比（误差 ≤1%）`,
    metrics.regionBar !== null &&
      metrics.segments.length === expected.length &&
      metrics.segments.every(
        (segment, index) =>
          Math.abs(segment.width / metrics.regionBar.width - expected[index].share) <=
          0.01,
      ),
    JSON.stringify(
      metrics.segments.map((segment, index) => [
        segment.continent,
        Number((segment.width / metrics.regionBar.width).toFixed(4)),
        Number(expected[index].share.toFixed(4)),
      ]),
    ),
  );
  check(
    `${label}: 三段宽度之和 = 条宽（段间 1px 间隙不撑宽）`,
    metrics.regionBar !== null &&
      Math.abs(
        metrics.segments.reduce((sum, segment) => sum + segment.width, 0) -
          metrics.regionBar.width,
      ) <= 1,
    JSON.stringify({
      bar: metrics.regionBar,
      widths: metrics.segments.map((segment) => segment.width),
    }),
  );
  // 三档健康状态仍在数据里（fixture 三档同屏），但只由圆点表达；条本身
  // 按节点占比取品牌色阶，不允许出现红 / 橙。
  const statuses = new Set(metrics.segments.map((segment) => segment.status));
  check(
    `${label}: 绿 / 黄 / 红三档健康状态同屏（只留给圆点）`,
    statuses.has("online") &&
      statuses.has("partial") &&
      statuses.has("offline"),
    JSON.stringify([...statuses]),
  );
  check(
    `${label}: 条段只用品牌色阶（--primary 0.85→0.18），无 success / warning / destructive 底色`,
    metrics.segments.every((segment, index) => {
      const expected =
        metrics.regionRampColors[
          Math.min(index, metrics.regionRampColors.length - 1)
        ];
      return (
        segment.fill === "primary" &&
        segment.ramp ===
          REGION_SEGMENT_RAMP[
            Math.min(index, REGION_SEGMENT_RAMP.length - 1)
          ] &&
        segment.background === expected &&
        segment.background !== "rgba(0, 0, 0, 0)"
      );
    }),
    JSON.stringify({
      segments: metrics.segments.map((segment, index) => [
        segment.continent,
        segment.status,
        segment.fill,
        segment.ramp,
        segment.background,
        metrics.regionRampColors[
          Math.min(index, metrics.regionRampColors.length - 1)
        ],
      ]),
      ramp: REGION_SEGMENT_RAMP,
    }),
  );
  check(
    `${label}: 图例色块走同一档品牌色阶（不再有状态圆点）`,
    metrics.labels.every((item, index) => {
      const expected =
        metrics.regionRampColors[
          Math.min(index, metrics.regionRampColors.length - 1)
        ];
      return (
        item.swatch !== null &&
        item.swatch.fill === "primary" &&
        item.swatch.background === expected &&
        Math.abs(item.ramp - REGION_SEGMENT_RAMP[
          Math.min(index, REGION_SEGMENT_RAMP.length - 1)
        ]) <= 1e-9 &&
        item.dot === false
      );
    }),
    JSON.stringify(
      metrics.labels.map((item, index) => [
        item.status,
        item.swatch,
        item.ramp,
        metrics.regionRampColors[
          Math.min(index, metrics.regionRampColors.length - 1)
        ],
        item.dot,
      ]),
    ),
  );
  // 图例 tags：每段一枚，全部在条的上方；tags 宽度由内容决定，不压条。
  check(
    `${label}: 每个大洲段都有一枚图例 tag，全部排在条的上方`,
    metrics.labels.length === metrics.segments.length &&
      metrics.regionBar !== null &&
      metrics.regionLabelRow !== null &&
      metrics.labels.every((item, index) => {
        const segment = metrics.segments[index];
        return (
          segment !== undefined &&
          item.continent === segment.continent &&
          item.status === segment.status &&
          item.total === segment.total &&
          item.online === segment.online &&
          item.bottom <= metrics.regionBar.top - 0.5
        );
      }),
    JSON.stringify({
      bar: metrics.regionBar,
      labelRow: metrics.regionLabelRow,
      labels: metrics.labels.map((item) => [
        item.continent,
        item.top,
        item.bottom,
      ]),
    }),
  );
  // 标签与条彻底分离：条整宽，tags 的底边距离条至少 1px。
  check(
    `${label}: 条整宽（= 地区分布内容宽）、圆角、tags 与条无重叠`,
    metrics.regionBar !== null &&
      metrics.regionRow !== null &&
      Math.abs(metrics.regionBar.width - metrics.regionRow.width) <= 1 &&
      metrics.regionBarRadius !== "0px" &&
      Math.max(...metrics.labels.map((item) => item.bottom)) <=
        metrics.regionBar.top - 0.5,
    JSON.stringify({
      bar: metrics.regionBar,
      row: metrics.regionRow,
      radius: metrics.regionBarRadius,
      maxLabelBottom: Math.max(...metrics.labels.map((item) => item.bottom)),
    }),
  );
  // 标题与 tags 在同一行起排（tags 可以换行，但标题不会被挤到条下面）。
  check(
    `${label}: 标题与 tags 首行同一水平线（标题在最左）`,
    metrics.regionTitle !== null &&
      metrics.regionLabelRow !== null &&
      metrics.regionTitle.right <= metrics.regionLabelRow.left + 0.5 &&
      Math.abs(
        metrics.regionTitle.top - Math.min(...metrics.regionLabelRows),
      ) <= 2,
    JSON.stringify({
      title: metrics.regionTitle,
      labelRow: metrics.regionLabelRow,
      rows: metrics.regionLabelRows,
    }),
  );
  if (narrow) {
    // 390：tags 换行，标题仍在首行，不横向溢出。
    check(
      `${label}: 390 tags 换行、标题仍在首行、不溢出`,
      new Set(metrics.regionLabelRows.map((top) => Math.round(top))).size >=
        2 &&
        metrics.scrollWidth <= metrics.viewport.width + 1 &&
        metrics.labels.every((item) => item.whiteSpace === "nowrap"),
      JSON.stringify({
        rows: metrics.regionLabelRows,
        scrollWidth: metrics.scrollWidth,
        viewport: metrics.viewport.width,
      }),
    );
  } else {
    // ≥sm：tags 宽度由内容决定，放不下时自然换行；不再按段宽对齐。
    const aligned = metrics.labels.filter((item, index) => {
      const segment = metrics.segments[index];
      return (
        segment !== undefined &&
        Math.abs(item.left - segment.left) <= 1 &&
        Math.abs(item.width - segment.width) <= 1
      );
    });
    const labelRows = new Set(
      metrics.regionLabelRows.map((top) => Math.round(top)),
    );
    check(
      `${label}: tags 宽度不按段占比（放不下就换行，已删除 <10% 简称对齐）`,
      aligned.length === 0 &&
        metrics.labels.every(
          (item) => item.borderRightWidth === 0 && item.whiteSpace === "nowrap",
        ) &&
        metrics.scrollWidth <= metrics.viewport.width + 1,
      JSON.stringify({
        rows: metrics.regionLabelRows,
        rowCount: labelRows.size,
        aligned,
        widths: metrics.labels.map((item) => item.width),
        borderRightWidths: metrics.labels.map((item) => item.borderRightWidth),
      }),
    );
  }
  // 所有 tag 都常驻「大洲名 + 在线/总数」，只在有离线 / 降级时追加小字。
  check(
    `${label}: tags 显示名称 + 在线/总数 + 可选「N 离线 / N 降级」小字`,
    metrics.labels.every((item) => {
      const text = (item.text ?? "").trim();
      const expectedOffline =
        item.offlineCount > 0 ? `${item.offlineCount} 离线` : null;
      const expectedDegraded =
        item.degradedCount > 0 ? `${item.degradedCount} 降级` : null;
      return (
        item.fontSize === "11px" &&
        item.color === metrics.mutedForeground &&
        item.countText === `${item.online}/${item.total}` &&
        text.includes(`${item.online}/${item.total}`) &&
        item.swatch !== null &&
        item.dot === false &&
        (expectedOffline === null
          ? item.offlineNote === null && !text.includes("离线")
          : item.offlineNote?.text === expectedOffline &&
            item.offlineNote.color === metrics.palette?.offline) &&
        (expectedDegraded === null
          ? item.degradedNote === null && !text.includes("降级")
          : item.degradedNote?.text === expectedDegraded &&
            item.degradedNote.color === metrics.palette?.partial)
      );
    }),
    JSON.stringify(
      metrics.labels.map((item) => [
        item.continent,
        item.share,
        item.text,
        item.offlineNote,
        item.degradedNote,
      ]),
    ),
  );
  check(
    `${label}: 标签是「地区分布」的从属信息，不重复常驻未分组项`,
    metrics.labels.filter((item) => item.continent === "OTHER").length === 1,
    JSON.stringify(metrics.labels.map((item) => item.continent)),
  );
  // 4px 高；整条圆角由父级裁切；段间 1px 缝由透明右边框露出父级背景色。
  check(
    `${label}: 条高 ${REGION_SEGMENT_HEIGHT}px、整条圆角、段间 1px 背景色缝`,
    metrics.regionBar !== null &&
      Math.abs(metrics.regionBar.height - REGION_SEGMENT_HEIGHT) <= 0.5 &&
      metrics.regionBarRadius !== null &&
      metrics.regionBarRadius !== "0px" &&
      metrics.segments.every(
        (segment, index) =>
          Math.abs(
            segment.borderRightWidth -
              (index < metrics.segments.length - 1
                ? REGION_SEGMENT_GAP
                : 0),
          ) <= 0.1,
      ),
    JSON.stringify({
      bar: metrics.regionBar,
      height: metrics.regionBarStyle?.height,
      radius: metrics.regionBarRadius,
      gaps: metrics.segments.map((segment) => segment.borderRightWidth),
    }),
  );
  check(
    `${label}: 堆叠条不超出卡片右缘`,
    metrics.regionRow !== null &&
      metrics.card !== null &&
      metrics.regionRow.right <= metrics.card.right - 1,
    JSON.stringify({
      regionRow: metrics.regionRow,
      card: metrics.card,
    }),
  );
  // 「其他」仍在条里，标签区不重复出现未分组项。
  const other = metrics.segments.find(
    (segment) => segment.continent === "OTHER",
  );
  check(
    `${label}: 无 country_code 的节点归到「其他」大洲`,
    other !== undefined && other.status === "partial",
    JSON.stringify(other),
  );
}

/**
 * 四列 KPI 的竖线：≥md 时列间 3 条 1px `border/60` 伪元素；390 堆叠时完全
 * 没有竖线。竖线属于列元素本身（height = 列高），不会伸到标题行 / 地区分布。
 */
function assertKpiDividers(label, metrics) {
  const columns = metrics.kpiColumns;
  const wide = metrics.viewport.width >= 768;
  const hidden = (column) =>
    column.divider.position === "static" ||
    column.divider.backgroundColor === "rgba(0, 0, 0, 0)";
  if (!wide) {
    check(
      `${label}: 390 四列堆叠时没有竖线`,
      columns.length === 4 &&
        columns.every(
          (column) =>
            hidden(column) &&
            column.borderLeftWidth === 0 &&
            column.borderRightWidth === 0,
        ),
      JSON.stringify(
        columns.map((column) => [
          column.kpi,
          column.divider.position,
          column.divider.backgroundColor,
          column.borderLeftWidth,
          column.borderRightWidth,
        ]),
      ),
    );
    return;
  }
  const stats = metrics.sections?.find((section) => section.name === "stats")
    ?.rect;
  const regions = metrics.sections?.find((section) => section.name === "regions")
    ?.rect;
  check(
    `${label}: ≥md 四列之间恰好 3 条 1px 竖线`,
    columns.length === 4 &&
      hidden(columns[0]) &&
      columns.slice(1).every(
        (column) =>
          column.divider.position === "absolute" &&
          column.divider.content !== "none" &&
          column.divider.width === "1px" &&
          column.divider.height === `${column.height}px` &&
          column.divider.left === "-20px" &&
          column.divider.backgroundColor !== "rgba(0, 0, 0, 0)",
      ),
    JSON.stringify(
      columns.map((column) => [
        column.kpi,
        column.divider.position,
        column.divider.width,
        column.divider.height,
        column.divider.left,
        column.divider.backgroundColor,
      ]),
    ),
  );
  check(
    `${label}: 竖线只在四列统计区内（不贯穿标题行 / 地区分布）`,
    stats !== undefined &&
      regions !== undefined &&
      columns.every(
        (column) =>
          column.top >= stats.top - 0.5 &&
          column.top + column.height <= stats.top + stats.height + 0.5,
      ) &&
      stats.top + stats.height <= regions.top + 0.5,
    JSON.stringify({
      stats,
      regions,
      columns: columns.map((column) => [
        column.kpi,
        column.top,
        column.height,
      ]),
    }),
  );
}


/**
 * 悬停第一段大洲：浮层最多 8 行国家明细，每行是「国旗 + 国家名 + 在线/总数 + 迷你条」。
 * 截图包含堆叠条与浮层；暗色 / 亮色各一张。
 */
async function checkRegionDetail(page, label, width, theme) {
  const expected = SEGMENTS[0].group;
  const segment = page.locator("[data-region-segment]").first();
  await segment.hover();
  await page.waitForSelector("[data-region-detail]", { timeout: 3_000 });
  // 标签的 font-weight 有 150ms 过渡，等它落定再读，避免量到 400；
  // 大量截图并行跑时 250ms 可能不够，直接等计算值到位（最多 2s）。
  await page
    .waitForFunction(
      () => {
        const active = document.querySelector(
          '[data-region-label][data-region-label-active="true"]',
        );
        return active !== null && Number(getComputedStyle(active).fontWeight) >= 600;
      },
      null,
      { timeout: 2_000 },
    )
    .catch(() => {});
  await page.waitForTimeout(250);
  const detail = page.locator("[data-region-detail]");
  const data = await detail.evaluate((element) => {
    const rows = [...element.querySelectorAll("[data-region-detail-row]")];
    const tooltip = element.closest('[data-slot="tooltip-content"]');
    const mutedProbe = document.createElement("span");
    mutedProbe.className = "bg-muted";
    mutedProbe.style.pointerEvents = "none";
    document.body.appendChild(mutedProbe);
    const mutedBackground = getComputedStyle(mutedProbe).backgroundColor;
    mutedProbe.remove();
    return {
      mutedBackground,
      mode: document
        .querySelector("[data-region-tooltip-mode]")
        ?.getAttribute("data-region-tooltip-mode"),
      continent: element.getAttribute("data-region-detail-continent"),
      countryCount: Number(
        element.getAttribute("data-region-detail-country-count"),
      ),
      rows: rows.map((row) => {
        const fill = row.querySelector("[data-region-mini-fill]");
        const miniBar = row.querySelector("[data-region-mini-bar]");
        const count = row.querySelector("[data-region-row-count]");
        const name = row.querySelector("[data-region-row-name]");
        const barCell = row.querySelector("[data-region-row-bar]");
        const rowRect = row.getBoundingClientRect();
        const countRect = count?.getBoundingClientRect();
        const nameRect = name?.getBoundingClientRect();
        const barRect = miniBar?.getBoundingClientRect();
        const barStyle = miniBar ? getComputedStyle(miniBar) : null;
        return {
          country: row.getAttribute("data-region-detail-country"),
          online: Number(row.getAttribute("data-region-detail-online")),
          total: Number(row.getAttribute("data-region-detail-total")),
          text: row.textContent,
          flag: row.querySelector("[data-region-flag]")?.textContent ?? "",
          miniFill: fill ? parseFloat(fill.style.width) : null,
          miniStatus: fill?.getAttribute("data-region-status") ?? null,
          rowHeight: rowRect.height,
          nameLeft: nameRect?.left ?? null,
          countRight: countRect?.right ?? null,
          countTop: countRect?.top ?? null,
          countBottom: countRect?.bottom ?? null,
          countFontVariantNumeric: count
            ? getComputedStyle(count).fontVariantNumeric
            : null,
          barTop: barRect?.top ?? null,
          barRight: barRect?.right ?? null,
          barLeft: barRect?.left ?? null,
          barWidth: barRect?.width ?? null,
          barHeight: barStyle?.height ?? null,
          barRadius: barStyle?.borderRadius ?? null,
          barBackground: barStyle?.backgroundColor ?? null,
          barCellExists: barCell !== null,
        };
      }),
      labels: [...document.querySelectorAll("[data-region-label]")].map(
        (label) => {
          const style = getComputedStyle(label);
          return {
            continent: label.getAttribute("data-region-continent"),
            active: label.getAttribute("data-region-label-active"),
            fontWeight: style.fontWeight,
            color: style.color,
          };
        },
      ),
      overviewRows: element.querySelectorAll("[data-region-overview-row]")
        .length,
      more:
        element.querySelector("[data-region-detail-more]")?.textContent ?? null,
      tooltipBackground:
        tooltip instanceof HTMLElement
          ? getComputedStyle(tooltip).backgroundColor
          : null,
      tooltipColor:
        tooltip instanceof HTMLElement
          ? getComputedStyle(tooltip).color
          : null,
    };
  });
  report.metrics[`${label}-region-detail`] = data;

  check(
    `${label}: 悬停段时 tooltip 只显示该大洲的国家明细`,
    data.mode === "country" &&
      data.continent === expected.continent &&
      data.countryCount === expected.countries.length &&
      data.overviewRows === 0,
    JSON.stringify(data),
  );
  check(
    `${label}: 明细行数 = min(8, 国家数) 且超出显示 +N`,
    data.rows.length === Math.min(8, expected.countries.length) &&
      (expected.countries.length > 8
        ? data.more === `+${expected.countries.length - 8}`
        : data.more === null),
    JSON.stringify({
      rows: data.rows.length,
      expected: Math.min(8, expected.countries.length),
      more: data.more,
    }),
  );
  check(
    `${label}: 明细每行是「国旗 + 国家名 + 在线/总数 + 迷你条」`,
    data.rows.every((row) => {
      const match = expected.countries.find(
        (country) => (country.country ?? "ungrouped") === row.country,
      );
      return (
        match !== undefined &&
        row.online === match.online &&
        row.total === match.total &&
        (row.text ?? "").includes(`${match.online}/${match.total}`) &&
        row.flag !== "" &&
        row.miniFill !== null &&
        Math.abs(row.miniFill - (row.online / row.total) * 100) <= 1 &&
        row.miniStatus ===
          (match.online > 0 && match.offline === 0
            ? "online"
            : match.online === 0
              ? "offline"
              : "partial")
      );
    }),
    JSON.stringify(data.rows),
  );
  check(
    `${label}: tooltip 用 popover 主题（不反色）`,
    data.tooltipBackground !== null &&
      data.tooltipColor !== null &&
      data.tooltipBackground !== "rgb(255, 255, 255)",
    JSON.stringify({
      background: data.tooltipBackground,
      color: data.tooltipColor,
    }),
  );
  // 行高一致；名称左、数字右（tabular-nums）、3px 迷你条压在数字下方。
  const row = data.rows[0];
  check(
    `${label}: tooltip 明细行高一致`,
    data.rows.length > 0 &&
      data.rows.every(
        (item) =>
          row !== undefined && Math.abs(item.rowHeight - row.rowHeight) <= 0.5,
      ),
    JSON.stringify(data.rows.map((item) => item.rowHeight)),
  );
  check(
    `${label}: 明细行 = 名称左 + 数字右 + 条在数字下`,
    row !== undefined &&
      data.rows.every(
        (item) =>
          item.nameLeft !== null &&
          item.countRight !== null &&
          item.countTop !== null &&
          item.countBottom !== null &&
          item.barTop !== null &&
          item.barRight !== null &&
          item.nameLeft < item.countRight - 1 &&
          Math.abs(item.barRight - item.countRight) <= 1 &&
          item.barTop >= item.countBottom - 0.5 &&
          item.barCellExists,
      ),
    JSON.stringify(
      data.rows.map((item) => ({
        country: item.country,
        nameLeft: item.nameLeft,
        countRight: item.countRight,
        countBottom: item.countBottom,
        barTop: item.barTop,
        barRight: item.barRight,
      })),
    ),
  );
  check(
    `${label}: 迷你条高 3px、胶囊圆角、底槽 bg-muted`,
    row !== undefined &&
      data.rows.every(
        (item) =>
          item.barHeight === "3px" &&
          item.barRadius !== null &&
          item.barRadius !== "0px" &&
          item.barBackground === data.mutedBackground,
      ),
    JSON.stringify({
      bar: row?.barHeight,
      radius: row?.barRadius,
      background: row?.barBackground,
      muted: data.mutedBackground,
    }),
  );
  check(
    `${label}: tooltip 数字 tabular-nums`,
    data.rows.length > 0 &&
      data.rows.every(
        (item) => item.countFontVariantNumeric === "tabular-nums",
      ),
    JSON.stringify(
      data.rows.map((item) => item.countFontVariantNumeric),
    ),
  );
  // 悬停段时，对应标签加粗 / 提亮；其它标签保持 muted。
  check(
    `${label}: 悬停段时对应标签加粗/提亮`,
    data.labels.length > 0 &&
      data.labels.filter((item) => item.active === "true").length === 1 &&
      data.labels[0].active === "true" &&
      Number(data.labels[0].fontWeight) >= 600 &&
      data.labels.slice(1).every((item) => Number(item.fontWeight) < 600),
    JSON.stringify(
      data.labels.map((item) => [
        item.continent,
        item.active,
        item.fontWeight,
      ]),
    ),
  );

  const regionRow = await page
    .locator('[data-slot="hero-region-distribution"]')
    .boundingBox();
  const detailBox = await detail.boundingBox();
  if (regionRow !== null && detailBox !== null) {
    const x = Math.max(0, Math.min(regionRow.x, detailBox.x) - 12);
    const y = Math.max(0, detailBox.y - 12);
    const right = Math.min(
      page.viewportSize()?.width ?? 1440,
      Math.max(regionRow.x + regionRow.width, detailBox.x + detailBox.width) + 12,
    );
    const bottom = Math.min(
      page.viewportSize()?.height ?? 900,
      Math.max(regionRow.y + regionRow.height, detailBox.y + detailBox.height) + 12,
    );
    await page.screenshot({
      path: resolve(OUT, `region-detail-hover-${width}-${theme}.png`),
      animations: "disabled",
      clip: {
        x,
        y,
        width: Math.max(1, right - x),
        height: Math.max(1, bottom - y),
      },
    });
    report.shots.push({
      name: `region-detail-hover-${width}-${theme}`,
      file: `region-detail-hover-${width}-${theme}.png`,
    });
  }
  await captureLocator(
    page,
    "[data-region-detail]",
    `region-detail-tooltip-${width}-${theme}`,
  );

  // 键盘聚焦同一段：不移动鼠标也应展开同一份国家明细。
  await page.mouse.move(5, 5);
  await page.waitForTimeout(250);
  await segment.focus();
  const keyboardOpen = await page
    .waitForSelector("[data-region-detail]", { timeout: 3_000 })
    .then(() => true)
    .catch(() => false);
  check(`${label}: 键盘聚焦段也展开国家明细`, keyboardOpen);
  if (keyboardOpen) {
    const keyboardBox = await page
      .locator("[data-region-detail]")
      .boundingBox();
    const keyboardBar = await page
      .locator('[data-slot="hero-region-distribution"]')
      .boundingBox();
    if (keyboardBox !== null && keyboardBar !== null) {
      const x = Math.max(0, Math.min(keyboardBar.x, keyboardBox.x) - 12);
      const y = Math.max(0, keyboardBox.y - 12);
      const right = Math.min(
        page.viewportSize()?.width ?? 1440,
        Math.max(
          keyboardBar.x + keyboardBar.width,
          keyboardBox.x + keyboardBox.width,
        ) + 12,
      );
      const bottom = Math.min(
        page.viewportSize()?.height ?? 900,
        Math.max(
          keyboardBar.y + keyboardBar.height,
          keyboardBox.y + keyboardBox.height,
        ) + 12,
      );
      await page.screenshot({
        path: resolve(OUT, `region-keyboard-focus-${width}-${theme}.png`),
        animations: "disabled",
        clip: {
          x,
          y,
          width: Math.max(1, right - x),
          height: Math.max(1, bottom - y),
        },
      });
      report.shots.push({
        name: `region-keyboard-focus-${width}-${theme}`,
        file: `region-keyboard-focus-${width}-${theme}.png`,
      });
    }
  }
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  await page.waitForTimeout(200);

  // 悬停标签本身也应高亮对应项并展开同一份国家明细。
  const firstLabel = page.locator("[data-region-label]").first();
  await firstLabel.hover();
  await page.waitForSelector("[data-region-detail]", { timeout: 3_000 });
  await page
    .waitForFunction(
      () => {
        const active = document.querySelector(
          '[data-region-label][data-region-label-active="true"]',
        );
        return active !== null && Number(getComputedStyle(active).fontWeight) >= 600;
      },
      null,
      { timeout: 2_000 },
    )
    .catch(() => {});
  await page.waitForTimeout(250);
  const labelHover = await page.evaluate(() => ({
    active: [
      ...document.querySelectorAll("[data-region-label]"),
    ].filter(
      (element) =>
        element.getAttribute("data-region-label-active") === "true",
    ).map((element) => element.getAttribute("data-region-continent")),
    mode: document
      .querySelector("[data-region-tooltip-mode]")
      ?.getAttribute("data-region-tooltip-mode"),
    weight: (() => {
      const active = document.querySelector(
        "[data-region-label][data-region-label-active='true']",
      );
      return active ? getComputedStyle(active).fontWeight : null;
    })(),
    segmentsActive: [
      ...document.querySelectorAll(
        "[data-region-segment][data-region-active='true']",
      ),
    ].map((element) => element.getAttribute("data-region-continent")),
  }));
  report.metrics[`${label}-label-hover`] = labelHover;
  check(
    `${label}: 悬停标签时对应项加粗、对应段高亮并展开该国明细`,
    labelHover.mode === "country" &&
      labelHover.active.length === 1 &&
      labelHover.active[0] === expected.continent &&
      labelHover.segmentsActive.length === 1 &&
      labelHover.segmentsActive[0] === expected.continent &&
      Number(labelHover.weight) >= 600,
    JSON.stringify(labelHover),
  );
  await page.mouse.move(5, 5);
  await page.waitForTimeout(250);

  // 悬停标签行与条之间的空隙（不压在某一段上）→ 总览：每个大洲一行。
  const labelRowBox = await page.locator("[data-region-labels]").boundingBox();
  const regionBarBox = await page.locator("[data-region-bar]").boundingBox();
  if (labelRowBox !== null && regionBarBox !== null) {
    await page.mouse.move(
      labelRowBox.x + 8,
      (labelRowBox.y + labelRowBox.height + regionBarBox.y) / 2,
    );
  }
  await page.waitForSelector("[data-region-overview]", { timeout: 3_000 });
  const overview = await page
    .locator("[data-region-overview]")
    .evaluate((element) => {
      const rows = [...element.querySelectorAll("[data-region-overview-row]")];
      return {
        mode: document
          .querySelector("[data-region-tooltip-mode]")
          ?.getAttribute("data-region-tooltip-mode"),
        continentCount: Number(
          element.getAttribute("data-region-overview-continent-count"),
        ),
        rows: rows.map((row) => {
          const fill = row.querySelector("[data-region-mini-fill]");
          const flag = row.querySelector("[data-region-flag]");
          return {
            continent: row.getAttribute("data-region-continent"),
            online: Number(row.getAttribute("data-region-online")),
            total: Number(row.getAttribute("data-region-total")),
            text: row.textContent,
            hasFlag: flag !== null,
            miniFill: fill ? parseFloat(fill.style.width) : null,
          };
        }),
        more:
          element.querySelector("[data-region-overview-more]")?.textContent ??
          null,
      };
    });
  report.metrics[`${label}-region-overview`] = overview;
  check(
    `${label}: 悬停条显示每个大洲一行的总览`,
    overview.mode === "overview" &&
      overview.rows.length === Math.min(8, GROUPS.length) &&
      overview.continentCount === overview.rows.length,
    JSON.stringify(overview),
  );
  check(
    `${label}: 总览每行都有国旗（或中性地球）+ 在线/总数 + 迷你条`,
    overview.rows.every((row) => {
      const group = GROUPS.find((item) => item.continent === row.continent);
      return (
        group !== undefined &&
        row.online === group.online &&
        row.total === group.total &&
        (row.text ?? "").includes(`${group.online}/${group.total}`) &&
        row.hasFlag &&
        row.miniFill !== null &&
        Math.abs(row.miniFill - (group.online / group.total) * 100) <= 1
      );
    }),
    JSON.stringify(overview.rows),
  );
  const overviewBox = await page
    .locator("[data-region-overview]")
    .boundingBox();
  const barBox = await page
    .locator('[data-slot="hero-region-distribution"]')
    .boundingBox();
  if (overviewBox !== null && barBox !== null) {
    const x = Math.max(0, Math.min(barBox.x, overviewBox.x) - 12);
    const y = Math.max(0, overviewBox.y - 12);
    const right = Math.min(
      page.viewportSize()?.width ?? 1440,
      Math.max(barBox.x + barBox.width, overviewBox.x + overviewBox.width) + 12,
    );
    const bottom = Math.min(
      page.viewportSize()?.height ?? 900,
      Math.max(barBox.y + barBox.height, overviewBox.y + overviewBox.height) +
        12,
    );
    await page.screenshot({
      path: resolve(OUT, `region-overview-hover-${width}-${theme}.png`),
      animations: "disabled",
      clip: {
        x,
        y,
        width: Math.max(1, right - x),
        height: Math.max(1, bottom - y),
      },
    });
    report.shots.push({
      name: `region-overview-hover-${width}-${theme}`,
      file: `region-overview-hover-${width}-${theme}.png`,
    });
  }
  await page.mouse.move(5, 5);
  await page.waitForTimeout(200);
}

/** 最短有向角差（度）。 */
function angleDelta(from, to) {
  const raw = (((to - from) % 360) + 360) % 360;
  return raw > 180 ? raw - 360 : raw;
}

/**
 * 大洲段 ↔ 地球联动：
 * - 悬停 / 键盘聚焦把该大洲的加权中心转到正面（600ms，误差 ≤5°），自转暂停；
 * - 同时挂上 0.45 的「非当前大洲」变暗倍率；
 * - 移开 / 失焦后自转恢复、变暗取消。
 *
 * 截图：悬停前 / 后各一张地球，键盘聚焦再来一张。
 */
async function checkRegionFocus(page, label, width, theme) {
  const before = await measure(page);
  // 选与当前朝向差得最远的大洲做翻转，避免自转恰好停在目标附近时看不出
  // 角度变化；键盘聚焦换第二远的一段，验证另一段也能驱动同一颗地球。
  const candidates = GROUPS
    .map((group, index) => ({
      group,
      index,
      target: continentFocusTarget(group),
    }))
    .filter((candidate) => candidate.target !== null)
    .map((candidate) => ({
      ...candidate,
      distance: Math.abs(
        angleDelta(before.globeRotation, candidate.target.lon),
      ),
    }))
    .sort((a, b) => b.distance - a.distance);
  const first = candidates[0];
  const second = candidates[1] ?? candidates[0];
  check(
    `${label}: 段的加权中心可计算`,
    first !== undefined && first.target.nodes > 0,
    JSON.stringify(candidates.slice(0, 3)),
  );
  if (!first) return;
  const { group, target, index: hoverIndex } = first;
  const group2 = second.group;
  const target2 = second.target;

  const beforeFile = await captureLocator(
    page,
    '[data-slot="hero-globe-stage"]',
    `focus-before-${width}-${theme}`,
  );

  const segmentLocator = page.locator("[data-region-segment]").nth(hoverIndex);
  await segmentLocator.hover();
  await page.waitForTimeout(GLOBE_FOCUS_MS + 250);
  const after = await measure(page);
  report.metrics[`${label}-focus-hover`] = after;

  check(
    `${label}: 悬停段后自转暂停`,
    after.globeAuto === "paused" && after.globeTween === "false",
    JSON.stringify({ auto: after.globeAuto, tween: after.globeTween }),
  );
  check(
    `${label}: 地球聚焦到 ${group.continent} 的加权中心`,
    after.focusContinent === group.continent &&
      Math.abs(after.focusLon - target.lon) <= 0.1 &&
      Math.abs(after.focusLat - target.lat) <= 0.1,
    JSON.stringify({
      focus: [after.focusContinent, after.focusLon, after.focusLat],
      target,
    }),
  );
  check(
    `${label}: 600ms 后目标大洲中心朝向（旋转误差 ≤5°）`,
    Math.abs(angleDelta(after.globeRotation, target.lon)) <= 5,
    JSON.stringify({
      rotation: after.globeRotation,
      targetLon: target.lon,
      delta: angleDelta(after.globeRotation, target.lon),
    }),
  );
  const expectedPitch = Math.max(
    -35,
    Math.min(35, target.lat - GLOBE_TILT_DEG),
  );
  check(
    `${label}: 600ms 后目标大洲纬度居中（俯仰误差 ≤5°）`,
    Math.abs(after.globePitch - expectedPitch) <= 5,
    JSON.stringify({ pitch: after.globePitch, expectedPitch, target }),
  );
  check(
    `${label}: 非当前大洲点阵变暗倍率 = 0.45`,
    after.focusDimAlpha === GLOBE_FOCUS_DIM_ALPHA,
    String(after.focusDimAlpha),
  );
  check(
    `${label}: 聚焦补间 600ms`,
    after.focusMs === GLOBE_FOCUS_MS,
    String(after.focusMs),
  );
  check(
    `${label}: 当前段标记 active、其余段压到 0.35`,
    after.segments.find((item) => item.continent === group.continent)
      ?.active === "true" &&
      after.segments
        .filter((item) => item.continent !== group.continent)
        .every(
          (item) =>
            item.dimmed === "true" &&
            Math.abs(item.opacity - 0.35) <= 0.01,
        ),
    JSON.stringify(
      after.segments.map((item) => [
        item.continent,
        item.active,
        item.opacity,
      ]),
    ),
  );
  const afterFile = await captureLocator(
    page,
    '[data-slot="hero-globe-stage"]',
    `focus-after-${width}-${theme}`,
  );
  check(
    `${label}: 段悬停前后地球角度变化（${before.globeRotation}° → ${after.globeRotation}°）`,
    Math.abs(angleDelta(before.globeRotation, after.globeRotation)) > 5 &&
      !readFileSync(resolve(OUT, beforeFile)).equals(
        readFileSync(resolve(OUT, afterFile)),
      ),
    JSON.stringify({
      before: before.globeRotation,
      after: after.globeRotation,
    }),
  );

  // 移开指针：自转恢复、变暗取消。
  await page.mouse.move(5, 5);
  await page.waitForTimeout(350);
  const resumed = await measure(page);
  check(
    `${label}: 指针离开段后自转恢复`,
    resumed.globeAuto === "spinning" && resumed.focusContinent === null,
    JSON.stringify({
      auto: resumed.globeAuto,
      focus: resumed.focusContinent,
    }),
  );

  if (!target2 || !group2) return;
  // 键盘聚焦另一段：不点鼠标也能联动。
  await page.locator("[data-region-segment]").nth(second.index).focus();
  await page.waitForTimeout(GLOBE_FOCUS_MS + 250);
  const keyboard = await measure(page);
  report.metrics[`${label}-focus-keyboard`] = keyboard;
  check(
    `${label}: 键盘聚焦另一段也联动地球`,
    keyboard.focusContinent === group2.continent &&
      keyboard.globeAuto === "paused" &&
      Math.abs(angleDelta(keyboard.globeRotation, target2.lon)) <= 5,
    JSON.stringify({
      focus: keyboard.focusContinent,
      rotation: keyboard.globeRotation,
      target: target2,
      auto: keyboard.globeAuto,
    }),
  );
  await captureLocator(
    page,
    '[data-slot="hero-globe-stage"]',
    `focus-keyboard-${width}-${theme}`,
  );

  // 失焦：恢复自转。
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  await page.waitForTimeout(350);
  const blurred = await measure(page);
  check(
    `${label}: 失焦后自转恢复`,
    blurred.globeAuto === "spinning" && blurred.focusContinent === null,
    JSON.stringify({
      auto: blurred.globeAuto,
      focus: blurred.focusContinent,
    }),
  );

  // 变暗不只写 data 属性：固定聚焦欧洲，读同一帧里法国（聚焦大洲 EU、
  // 有节点所以保持 0.9）与中国西部（非聚焦 AS）的陆地点阵 alpha。
  const euSegment = page.locator(
    '[data-region-segment][data-region-continent="EU"]',
  );
  if ((await euSegment.count()) === 0) return;
  await euSegment.hover();
  await page.waitForTimeout(GLOBE_FOCUS_MS + 250);
  const euView = await measure(page);
  const dimAlpha = await page.evaluate(
    ({ rotationDeg, pitchDeg, tiltDeg, points }) => {
      const canvas = document.querySelector("[data-globe-canvas]");
      const disc = document.querySelector("[data-globe-disc]");
      if (!(canvas instanceof HTMLCanvasElement) || !disc) return null;
      const rect = canvas.getBoundingClientRect();
      const discBox = disc.getBoundingClientRect();
      const ctx = canvas.getContext("2d");
      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;
      const radius = Math.min(discBox.width, discBox.height) / 2 - 1;
      const tilt = ((tiltDeg + pitchDeg) * Math.PI) / 180;
      const maxAlpha = (x, y) => {
        const px = Math.round((x - rect.left) * scaleX);
        const py = Math.round((y - rect.top) * scaleY);
        let best = 0;
        let bestPixel = null;
        for (let dy = -4; dy <= 4; dy += 1) {
          for (let dx = -4; dx <= 4; dx += 1) {
            const data = ctx.getImageData(px + dx, py + dy, 1, 1).data;
            if (data[3] > best) {
              best = data[3];
              bestPixel = [data[0], data[1], data[2], data[3]];
            }
          }
        }
        return { alpha: best, pixel: bestPixel, at: [px, py] };
      };
      return points.map((point) => {
        const lon = (point.lon * Math.PI) / 180 - (rotationDeg * Math.PI) / 180;
        const lat = (point.lat * Math.PI) / 180;
        const cosLat = Math.cos(lat);
        const sinLat = Math.sin(lat);
        const cosTilt = Math.cos(tilt);
        const sinTilt = Math.sin(tilt);
        const x3 = cosLat * Math.sin(lon);
        const y3 = cosTilt * sinLat - sinTilt * cosLat * Math.cos(lon);
        const z = sinTilt * sinLat + cosTilt * cosLat * Math.cos(lon);
        if (z <= 0) return { country: point.country, alpha: null, z };
        return {
          country: point.country,
          ...maxAlpha(
            rect.left + rect.width / 2 + x3 * radius,
            rect.top + rect.height / 2 - y3 * radius,
          ),
          z,
        };
      });
    },
    {
      rotationDeg: euView.globeRotation,
      pitchDeg: euView.globePitch,
      tiltDeg: GLOBE_TILT_DEG,
      // 法国南部（EU，有节点 → 保持亮）与中国西部（AS，非聚焦 → 0.45）。
      points: [
        { country: "FR", lon: 0, lat: 44 },
        { country: "CN", lon: 90, lat: 35 },
      ],
    },
  );
  report.metrics[`${label}-focus-dim`] = dimAlpha;
  const frAlpha = dimAlpha?.find((item) => item.country === "FR")?.alpha;
  const cnAlpha = dimAlpha?.find((item) => item.country === "CN")?.alpha;
  check(
    `${label}: 非聚焦大洲点阵实际变暗（EU 法国 ${frAlpha} vs AS 中国 ${cnAlpha} / 255）`,
    typeof frAlpha === "number" &&
      typeof cnAlpha === "number" &&
      frAlpha > cnAlpha + 40 &&
      cnAlpha <= 160,
    JSON.stringify(dimAlpha),
  );
  await page.mouse.move(5, 5);
  await page.waitForTimeout(250);
}

/**
 * hover 态：24px `?` 从 muted 变为 foreground，并浮起一层极淡的 bg-muted/60；
 * 同时 tooltip 展开（悬停即可读完整图例）。
 */
async function checkHintHover(page, label, metrics) {
  const trigger = page.locator('[data-slot="hero-region-hint"]');
  await trigger.hover();
  await page.waitForSelector(
    '[data-slot="tooltip-content"] [data-globe-hint-text]',
    { timeout: 5_000 },
  );
  // 忙机器上 150ms 的颜色过渡可能还没落到最终值；等到 computed color 真的
  // 变成 foreground（最多 3s），再读背景，断言本身不变。
  await page
    .waitForFunction(
      (foreground) => {
        const element = document.querySelector(
          '[data-slot="hero-region-hint"]',
        );
        return (
          element !== null &&
          getComputedStyle(element).color === foreground &&
          getComputedStyle(element).backgroundColor !== "rgba(0, 0, 0, 0)"
        );
      },
      metrics.foreground,
      { timeout: 3_000 },
    )
    .catch(() => {});
  const style = await page.evaluate(() => {
    const element = document.querySelector('[data-slot="hero-region-hint"]');
    if (!element) return null;
    const computed = getComputedStyle(element);
    return {
      color: computed.color,
      backgroundColor: computed.backgroundColor,
      tooltipOpen:
        document.querySelector(
          '[data-slot="tooltip-content"] [data-globe-hint-text]',
        ) !== null,
    };
  });
  report.metrics[`${label}-hint-hover`] = style;
  check(
    `${label}: hover 时 \`?\` 变 foreground + 极淡 bg-muted/60`,
    style !== null &&
      style.tooltipOpen === true &&
      style.color === metrics.foreground &&
      style.backgroundColor !== metrics.hint.backgroundColor &&
      style.backgroundColor !== "rgba(0, 0, 0, 0)" &&
      /\/\s*0\.6\s*\)$/.test(style.backgroundColor),
    JSON.stringify({
      style,
      foreground: metrics.foreground,
      muted: metrics.muted,
      baseBackground: metrics.hint.backgroundColor,
    }),
  );
  await page.keyboard.press("Escape");
  await page.mouse.move(5, 5);
  await page.waitForTimeout(250);
}

async function runViewport(browser, base, { width, height, theme }) {
  const label = `${width}/${theme}`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
    reducedMotion: "no-preference",
    locale: "zh-CN",
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertCommon(label, metrics, HINT_ARIA_ZH);
  check(
    `${label}: 地区分布行末的 \`?\` 无可见文案`,
    metrics.hint.visibleText === "",
    JSON.stringify({ text: metrics.hint.visibleText }),
  );
  check(
    `${label}: 提示已从球面搬到地区分布行（不再压地球）`,
    metrics.hint.rect !== null &&
      metrics.regionRow !== null &&
      metrics.hint.rect.top >= metrics.regionRow.top - 1 &&
      metrics.hint.rect.bottom <= metrics.regionRow.bottom + 1 &&
      (metrics.frame === null ||
        metrics.hint.rect.right <= metrics.frame.left + 0.5 ||
        metrics.hint.rect.bottom <= metrics.frame.top + 0.5),
    JSON.stringify({
      hint: metrics.hint.rect,
      region: metrics.regionRow,
      frame: metrics.frame,
    }),
  );
  check(
    `${label}: 页头 aria-label 是「服务概况」`,
    metrics.heroAria === HERO_ARIA_ZH,
    metrics.heroAria,
  );
  // 默认 fixture 是「部分异常」：warning 色调标签 + 图标，没有状态点、不呼吸；
  // 低可用率不在标题行里，而是「24h 可用率」数字右侧的同行副标。
  check(
    `${label}: 定性标签 = warning 淡底 + 图标，状态行可换行`,
    metrics.headline !== null &&
      metrics.headline.text.length > 0 &&
      metrics.headline.display === "flex" &&
      metrics.headline.flexWrap === "wrap" &&
      metrics.headline.verdict.kind === "partial" &&
      metrics.headline.verdict.color === metrics.palette?.partial &&
      metrics.headline.verdict.backgroundColor !== "rgba(0, 0, 0, 0)" &&
      metrics.headline.verdict.borderRadius !== "0px" &&
      metrics.headline.verdict.icon !== null,
    JSON.stringify(metrics.headline),
  );
  check(
    `${label}: 状态行不超出卡片内容区`,
    metrics.headline !== null &&
      metrics.card !== null &&
      metrics.cardPaddingLeft !== null &&
      metrics.cardPaddingRight !== null &&
      metrics.headline.rect.left >=
        metrics.card.left + metrics.cardPaddingLeft - 0.5 &&
      metrics.headline.rect.right <=
        metrics.card.right - metrics.cardPaddingRight + 0.5 &&
      metrics.headline.rect.width <=
        metrics.card.width -
          metrics.cardPaddingLeft -
          metrics.cardPaddingRight +
          0.5,
    JSON.stringify({
      headline: metrics.headline?.rect,
      card: metrics.card,
      padding: [metrics.cardPaddingLeft, metrics.cardPaddingRight],
    }),
  );
  assertHeadlineCounts(label, metrics);
  check(
    `${label}: badge 里的 CpuIcon 是 14px muted`,
    metrics.busiestIcon !== null &&
      Math.abs(metrics.busiestIcon.width - 14) <= 0.5 &&
      Math.abs(metrics.busiestIcon.height - 14) <= 0.5 &&
      metrics.busiestIcon.color === metrics.mutedForeground,
    JSON.stringify(metrics.busiestIcon),
  );
  check(
    `${label}: 没有呼吸环 / 最大点光环（本轮删除）`,
    metrics.ringExists === false && metrics.glowExists === false,
    JSON.stringify({ ring: metrics.ringExists, glow: metrics.glowExists }),
  );

  if (width >= 1024) {
    assertWideLayout(label, metrics);
  } else {
    assertNarrowLayout(label, metrics);
  }
  assertRegionBar(label, metrics);
  assertKpiDividers(label, metrics);
  check(
    `${label}: 服务器卡副行不再显示延迟`,
    metrics.serverCardTexts.length > 0 &&
      metrics.serverCardTexts.every(
        (cardText) =>
          !/延迟|Latency/i.test(cardText) &&
          !/\b\d+\s*ms\b/i.test(cardText),
      ),
    JSON.stringify(metrics.serverCardTexts.slice(0, 3)),
  );
  await checkHintHover(page, label, metrics);

  await captureLocator(page, '[data-slot="hero-globe-stage"]', `globe-${width}-${theme}`);
  // 地球方框本身（不含页面其它部分）：肉眼确认球面点阵与卡片渐隐的接缝。
  await captureLocator(
    page,
    '[data-slot="hero-globe-frame"]',
    `globe-frame-${width}-${theme}`,
  );
  // 球体特写：带 20px 外扩，把边缘光晕和球下方落影一起裁进来。
  const frameBox = await page
    .locator('[data-slot="hero-globe-frame"]')
    .boundingBox();
  if (frameBox) {
    await capture(page, `globe-closeup-${width}-${theme}`, {
      clip: {
        x: Math.max(0, frameBox.x - 20),
        y: Math.max(0, frameBox.y - 20),
        width: frameBox.width + 40,
        height: frameBox.height + 56,
      },
    });
  }
  // 标记聚合：JP 4 台全在线（灰边）、CN 3 台含 1 离线（红边）、
  // KR 2 台全离线（红边 + 数字）、IN 1 台离线（红实心）。
  await captureLocator(
    page,
    "[data-node-globe]",
    `markers-${width}-${theme}`,
  );
  await captureLocator(page, "[data-hero]", `hero-${width}-${theme}`);
  // 卡片与地球同高特写：底部 72px + 16px 间距 + 工具栏一行，肉眼确认
  // 左卡片底边与右地球底边齐平、下面只剩 mt-4 的 16px。
  if (width >= 1024 && metrics.card !== null) {
    const top = Math.max(0, Math.round(metrics.card.bottom - 72));
    await capture(page, `hero-bottom-seam-${width}-${theme}`, {
      clip: { x: 0, y: top, width, height: 168 },
    });
  }
  await captureLocator(
    page,
    '[data-slot="hero-region-distribution"]',
    `region-bar-${width}-${theme}`,
  );
  await captureLocator(
    page,
    '[data-slot="hero-kpi-section"]',
    `kpi-grid-${width}-${theme}`,
  );
  if (width < 1024) {
    await capture(page, `page-${width}-${theme}`, { fullPage: true });
  } else {
    await capture(page, `viewport-${width}-${theme}`);
  }

  // 图例说明收在「地区分布」行末的提示里：悬停展开 tooltip，单独留一张证据图。
  // 1440 / 390 都测：亮色下必须是浅色卡片底，不能是黑底。
  await checkHintTooltip(
    page,
    label,
    HINT_ZH,
    LEGEND_ZH,
    `hint-tooltip-${width}-${theme}`,
  );
  // 悬停 / 键盘聚焦在 1440 与 390 都验一遍；地球联动只在 ≥lg 有空间做。
  await checkRegionDetail(page, label, width, theme);
  if (width >= 1024) {
    await checkRegionFocus(page, label, width, theme);
  }

  // 自转：间隔 1.5s 的两张画布截图必须不同（0.08 rad/s ≈ 6.9°）。
  const first = await captureCanvas(page);
  await page.waitForTimeout(1500);
  const second = await captureCanvas(page);
  check(
    `${label}: 地球在旋转（1.5s 两次截图像素不同）`,
    !first.equals(second),
    `bytes ${first.length} / ${second.length}`,
  );
  writeFileSync(resolve(OUT, `${width}-${theme}-rotation-a.png`), first);
  writeFileSync(resolve(OUT, `${width}-${theme}-rotation-b.png`), second);
  report.shots.push({
    name: `${width}-${theme}-rotation-a`,
    file: `${width}-${theme}-rotation-a.png`,
  });
  report.shots.push({
    name: `${width}-${theme}-rotation-b`,
    file: `${width}-${theme}-rotation-b.png`,
  });

  // 卡片渐隐 / 与地球交界处的像素验收（量完会恢复地球与文字）。
  await checkFade(page, label, width);

  // 主题切换由 MutationObserver 触发重绘：只改 data-theme 也应该变亮 / 变暗。
  const beforeTheme = await captureCanvas(page);
  await page.evaluate(() => {
    const root = document.documentElement;
    root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
    root.classList.toggle("dark", root.dataset.theme === "dark");
  });
  await page.waitForTimeout(150);
  const afterTheme = await captureCanvas(page);
  check(
    `${label}: 主题变化触发地球重绘`,
    !beforeTheme.equals(afterTheme),
    `bytes ${beforeTheme.length} / ${afterTheme.length}`,
  );

  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 顶部定性标签：重做后不再呼吸——warning / success / destructive 三档都是
 * 「淡色底 + 图标 + 文字」的静态标签。这里专门验证 DOM 里没有任何
 * `.status-breathe`，也没有状态点 / 比例条，并留一张标签特写。
 */
async function runHeadlineBreath(browser, base, theme) {
  const label = `1440/${theme}-headline-static`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme,
    reducedMotion: "no-preference",
    locale: "zh-CN",
    status: PUBLIC_STATUS,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  const headline = metrics.headline;
  const animating = await page.evaluate(() => {
    // 地球自己的汇总节点仍有呼吸环（在卡片之外）；这里只看标题行里有没有
    // 残留的呼吸点 / 状态点 / 比例条。
    const card = document.querySelector("[data-hero-card]");
    const nodes = [
      ...(card ? card.querySelectorAll(".status-breathe") : []),
      ...(card ? card.querySelectorAll("[data-hero-headline-dot]") : []),
      ...document.querySelectorAll('[data-slot="hero-status-bar"]'),
    ];
    return nodes.map((node) => ({
      tag: node.tagName,
      className: node.getAttribute("class") ?? "",
      animationName: getComputedStyle(node).animationName,
    }));
  });
  report.metrics[`${label}-animation`] = animating;
  check(
    `${label}: 定性标签是静态的（不再呼吸、没有状态点 / 比例条）`,
    headline !== null &&
      headline.verdict.kind === "partial" &&
      headline.verdict.icon !== null &&
      headline.separators === 0 &&
      headline.ratioBar === 0 &&
      animating.length === 0,
    JSON.stringify({ verdict: headline?.verdict ?? null, animating }),
  );
  check(
    `${label}: 定性文字 semibold、13px、warning 色调`,
    headline !== null &&
      Number(headline.verdict.fontWeight) >= 600 &&
      headline.verdict.fontSize === "13px" &&
      headline.verdict.color === metrics.palette?.partial,
    JSON.stringify({ verdict: headline?.verdict ?? null, palette: metrics.palette }),
  );
  await captureLocator(
    page,
    '[data-slot="hero-headline"]',
    `headline-static-1440-${theme}`,
  );
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/** reduced-motion：状态行本来就不动，和常规模式完全一致。 */
async function runHeadlineReducedMotion(browser, base) {
  const label = "1440/reduced-motion-headline";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    reducedMotion: "reduce",
    locale: "zh-CN",
    status: PUBLIC_STATUS,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  const animations = await page.evaluate(() => {
    const card = document.querySelector("[data-hero-card]");
    const nodes = card ? [...card.querySelectorAll(".status-breathe")] : [];
    return nodes.map((node) => getComputedStyle(node).animationName);
  });
  check(
    `${label}: reduced-motion 下状态行同样没有任何呼吸动画`,
    metrics.headline?.verdict.icon !== null &&
      metrics.headline?.ratioBar === 0 &&
      animations.length === 0,
    JSON.stringify({ animations, headline: metrics.headline?.verdict ?? null }),
  );
  await captureLocator(
    page,
    '[data-slot="hero-headline"]',
    "headline-reduced-motion-1440-dark",
  );
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 三种定性 × 1440/390 × 亮暗：截图 + 结构断言。
 *
 * - 定性短句按 fixture 映射（部分节点异常 / 全部正常 / 全部离线）；
 * - 标签色调随定性（warning / success / destructive），始终是静态图标 + 文字；
 * - 计数 / 低可用率副标条件统一交给 `assertHeadlineCounts`；
 * - 390 下允许换行：状态行 flex-wrap，宽度不超卡片内容区且整页不横滚。
 *
 * 额外跑一组 5 台低可用率数据，留一张「部分异常 + 可用率数值右侧副标」截图。
 */
async function runHeadlineVerdicts(
  browser,
  base,
  { width, height, theme, status, verdict, name, expectedLow = 0 },
) {
  const label = `${width}/${theme}/headline-${name}`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
    reducedMotion: "no-preference",
    locale: "zh-CN",
    status,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  const headline = metrics.headline;
  const expectedText = zh.publicStatus.hero[
    verdict === "partial"
      ? "verdictPartial"
      : verdict === "all-online"
        ? "verdictAllOnline"
        : "verdictAllOffline"
  ];
  const expectedTone =
    verdict === "all-online"
      ? metrics.palette?.online
      : verdict === "all-offline"
        ? metrics.palette?.offline
        : metrics.palette?.partial;

  check(
    `${label}: 定性文案 = ${expectedText}`,
    headline !== null &&
      headline.verdict.kind === verdict &&
      headline.verdict.text === expectedText,
    JSON.stringify(headline?.verdict ?? null),
  );
  check(
    `${label}: 定性标签按结论取色（${verdict}），静态无状态点`,
    headline !== null &&
      headline.verdict.color === expectedTone &&
      headline.verdict.backgroundColor !== "rgba(0, 0, 0, 0)" &&
      headline.verdict.icon !== null &&
      headline.ratioBar === 0,
    JSON.stringify({
      verdict: headline?.verdict ?? null,
      tone: expectedTone,
      ratioBar: headline?.ratioBar,
    }),
  );
  check(
    `${label}: 状态行 = 可换行 flex、直接落在卡片内容盒里`,
    headline !== null &&
      headline.flexWrap === "wrap" &&
      headline.display === "flex" &&
      headline.separators === 0 &&
      headline.order.length === 2 &&
      headline.order[0] === "verdict" &&
      headline.order[1] === "counts",
    JSON.stringify({
      display: headline?.display,
      flexWrap: headline?.flexWrap,
      order: headline?.order,
      separators: headline?.separators,
    }),
  );
  check(
    `${label}: 低可用率副标条件（低可用率 ${expectedLow} 台）`,
    headline !== null &&
      metrics.headlineStats?.lowAvailability === expectedLow &&
      (expectedLow > 0
        ? headline.lowAvailability !== null &&
          headline.lowAvailability.count === expectedLow &&
          headline.lowAvailability.inUptimeColumn === true
        : headline.lowAvailability === null),
    JSON.stringify({
      lowAvailability: metrics.headlineStats?.lowAvailability,
      note: headline?.lowAvailability ?? null,
    }),
  );
  check(
    `${label}: 390 下不横向溢出，状态行落在卡片内容区`,
    metrics.scrollWidth <= width + 1 &&
      metrics.bodyScrollWidth <= width + 1 &&
      headline !== null &&
      metrics.card !== null &&
      metrics.cardPaddingLeft !== null &&
      metrics.cardPaddingRight !== null &&
      headline.rect.left >= metrics.card.left + metrics.cardPaddingLeft - 0.5 &&
      headline.rect.right <=
        metrics.card.right - metrics.cardPaddingRight + 0.5,
    JSON.stringify({
      scrollWidth: metrics.scrollWidth,
      bodyScrollWidth: metrics.bodyScrollWidth,
      headline: headline?.rect,
      card: metrics.card,
    }),
  );
  if (width < 640 && expectedLow > 0) {
    check(
      `${label}: 390 低可用率副标留在可用率列内（不挤出卡片）`,
      headline?.lowAvailability !== null &&
        headline?.lowAvailability.rect.left >=
          (headline?.lowAvailability.valueRect?.left ?? 0) - 0.5 &&
        headline.lowAvailability.rect.right <=
          metrics.card.right - metrics.cardPaddingRight + 0.5,
      JSON.stringify({
        note: headline?.lowAvailability?.rect ?? null,
        value: headline?.lowAvailability?.valueRect ?? null,
        card: metrics.card,
      }),
    );
  }
  assertHeadlineCounts(label, metrics);

  await captureLocator(
    page,
    '[data-slot="hero-headline"]',
    `headline-${name}-${width}-${theme}`,
  );
  await captureLocator(
    page,
    "[data-hero]",
    `headline-${name}-hero-${width}-${theme}`,
  );
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 全部离线整页：页头是唯一的时间来源，hero 下方不再补「最近一次更新」。
 *
 * 断言 DOM 里 `更新于 HH:MM:SS` 的文本节点有且只有 1 个（页头），
 * 已删除的 `allOfflineNote` / 「最近一次更新」在页面与语言包里都不再出现；
 * 同时确认 hero 的结论由定性标签「全部离线」+ 右侧「无在线节点」表达，
 * 补上 1440 / 390 × 亮暗的整页与视口截图。
 */
async function runAllOffline(browser, base, { width, height, theme }) {
  const label = `${width}/${theme}/all-offline`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
    reducedMotion: "no-preference",
    locale: "zh-CN",
    status: ALL_OFFLINE_STATUS,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;

  const time = formatClockTime(ALL_OFFLINE_STATUS.generated_at);
  const updatedLabel = zh.publicStatus.updatedAt.replace("{time}", time);
  const audit = await page.evaluate(
    ({ updatedLabel: expected, note }) => {
      const textNodes = [];
      const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
      );
      while (walker.nextNode()) {
        const value = (walker.currentNode.nodeValue ?? "").trim();
        if (value.length > 0) textNodes.push(value);
      }
      const busiestHint = document.querySelector(
        '[data-slot="hero-busiest-hint"]',
      );
      return {
        updated: textNodes.filter((value) => value.includes(expected)).length,
        staleNote: textNodes.filter((value) => value.includes(note)).length,
        staleInBody: document.body.innerText.includes(note),
        busiestHint: busiestHint?.textContent ?? null,
        busiestBadge:
          document.querySelector('[data-slot="hero-busiest-badge"]') !== null,
      };
    },
    { updatedLabel, note: "最近一次更新" },
  );
  report.metrics[`${label}/update-time`] = audit;

  check(
    `${label}: DOM 中「${updatedLabel}」只出现 1 次`,
    audit.updated === 1,
    JSON.stringify({ updated: audit.updated, expected: updatedLabel }),
  );
  check(
    `${label}: 已删除的「最近一次更新」不再渲染`,
    audit.staleNote === 0 && !audit.staleInBody,
    JSON.stringify({
      staleNote: audit.staleNote,
      staleInBody: audit.staleInBody,
    }),
  );
  check(
    `${label}: allOfflineNote 键已从 zh-CN / en 移除`,
    zh.publicStatus.allOfflineNote === undefined &&
      en.publicStatus.allOfflineNote === undefined,
    JSON.stringify({
      zh: zh.publicStatus.allOfflineNote ?? null,
      en: en.publicStatus.allOfflineNote ?? null,
    }),
  );
  check(
    `${label}: hero 由「全部离线」+「无在线节点」表达，不再补时间说明`,
    metrics.headline?.verdict.kind === "all-offline" &&
      metrics.headline.verdict.text ===
        zh.publicStatus.hero.verdictAllOffline &&
      audit.busiestHint === zh.publicStatus.summary.busiestHint &&
      audit.busiestBadge === false,
    JSON.stringify({
      verdict: metrics.headline?.verdict ?? null,
      busiestHint: audit.busiestHint,
      busiestBadge: audit.busiestBadge,
    }),
  );

  await capture(page, `all-offline-viewport-${width}-${theme}`);
  await capture(page, `all-offline-page-${width}-${theme}`, { fullPage: true });
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 交界处 3x 特写：卡片右缘淡出 + 地球左缘点阵压在同一块背景上。
 * 亮暗各一张，用于肉眼确认「没有硬边」。
 */
/**
 * 可用率三档色阶：98.96 / 94 / 89 各自截图，并断言 98.96 不再是 amber。
 */
async function runAvailabilityTones(browser, base, theme, width) {
  const label = `${width}/${theme}-availability-tones`;
  const height = width >= 1024 ? 900 : 1000;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
    reducedMotion: "reduce",
    locale: "zh-CN",
    status: AVAILABILITY_TONE_STATUS,
  });
  const root = await page.evaluate(() => {
    const root = document.documentElement;
    const probe = document.createElement("span");
    probe.style.color = "var(--foreground)";
    document.body.appendChild(probe);
    const foreground = getComputedStyle(probe).color;
    probe.remove();
    const probeWarning = document.createElement("span");
    probeWarning.style.color = "var(--warning)";
    document.body.appendChild(probeWarning);
    const warning = getComputedStyle(probeWarning).color;
    probeWarning.remove();
    const probeDestructive = document.createElement("span");
    probeDestructive.style.color = "var(--destructive)";
    document.body.appendChild(probeDestructive);
    const destructive = getComputedStyle(probeDestructive).color;
    probeDestructive.remove();
    const colorOf = (element) => {
      const value = element?.querySelector("span");
      return value ? getComputedStyle(value).color : null;
    };
    const cards = [
      ...document.querySelectorAll('[data-slot="status-server-grid"] > *'),
    ].slice(0, 3);
    return {
      theme: root.dataset.theme ?? null,
      foreground,
      warning,
      destructive,
      rows: cards.map((card) => {
        const tone = card.querySelector("[data-availability-tone]");
        return {
          tone: tone?.getAttribute("data-availability-tone") ?? null,
          text: tone?.textContent?.replace(/\s+/g, " ").trim() ?? null,
          color: colorOf(tone),
        };
      }),
    };
  });
  report.metrics[label] = root;
  const expected = ["ok", "warn", "down"];
  const percents = ["98.96", "94", "89"];
  root.rows.forEach((row, index) => {
    check(
      `${label}: 第 ${index + 1} 张卡可用率 ${percents[index]}% → ${expected[index]}`,
      row.tone === expected[index] &&
        row.text?.startsWith(`${percents[index]}%`),
      JSON.stringify(row),
    );
  });
  check(
    `${label}: 98.96% 用前景色，不是 amber`,
    root.rows[0]?.color === root.foreground &&
      root.rows[0]?.color !== root.warning &&
      root.rows[0]?.tone !== "warn",
    JSON.stringify({ row: root.rows[0], foreground: root.foreground, warning: root.warning }),
  );
  check(
    `${label}: 94% 是 warning、89% 是 destructive`,
    root.rows[1]?.color === root.warning &&
      root.rows[2]?.color === root.destructive,
    JSON.stringify({
      warn: root.rows[1],
      down: root.rows[2],
      warning: root.warning,
      destructive: root.destructive,
    }),
  );
  const cards = page.locator('[data-slot="status-server-grid"] > *');
  for (let index = 0; index < 3; index += 1) {
    const prefix = ["9896", "94", "89"][index];
    await cards.nth(index).screenshot({
      path: resolve(OUT, `availability-${prefix}-${width}-${theme}.png`),
      animations: "disabled",
    });
    report.shots.push({
      name: `availability-${prefix}-${width}-${theme}`,
      file: `availability-${prefix}-${width}-${theme}.png`,
    });
  }
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

async function runFadeCloseup(browser, base, theme) {
  const label = `1440/${theme}-fade-seam`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme,
    reducedMotion: "reduce",
    locale: "zh-CN",
    deviceScaleFactor: 3,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  const overlap =
    metrics.card !== null && metrics.stage !== null
      ? Number((metrics.card.right - metrics.stage.left).toFixed(2))
      : null;
  check(
    `${label}: 卡片与地球重叠 ${overlap ?? "—"}px（32–48px）`,
    overlap !== null && overlap >= 32 && overlap <= 48,
    JSON.stringify({ card: metrics.card, stage: metrics.stage, overlap }),
  );
  const x = Math.max(0, metrics.stage.left - 130);
  const y = Math.max(0, metrics.card.top + 12);
  const right = Math.min(metrics.viewport.width, metrics.stage.left + 130);
  const bottom = metrics.card.bottom - 12;
  await capture(page, `fade-seam-1440-${theme}`, {
    clip: {
      x,
      y,
      width: Math.max(1, right - x),
      height: Math.max(1, bottom - y),
    },
  });
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/** reduced-motion：静止、可悬停、节点三色与 tooltip 的确定性取样。 */
async function runStatic(browser, base) {
  const label = "1440/reduced-motion";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    reducedMotion: "reduce",
    locale: "zh-CN",
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertCommon(label, metrics, HINT_ARIA_ZH);
  check(
    `${label}: 地球处于静止模式`,
    metrics.globeMode === "static",
    metrics.globeMode,
  );
  check(
    `${label}: 没有呼吸环 / 光晕（本轮直接删除）`,
    metrics.ringExists === false && metrics.glowExists === false,
    JSON.stringify({ ring: metrics.ringExists, glow: metrics.glowExists }),
  );
  check(
    `${label}: 面向节点最多的国家（JP 约东经 137°）`,
    metrics.globeFacing !== null &&
      Math.abs(Number(metrics.globeFacing) - Math.round(FACING_DEG)) <= 1,
    String(metrics.globeFacing),
  );

  // 1.5s 后两张画布截图必须完全相同。
  const first = await captureCanvas(page);
  await page.waitForTimeout(1500);
  const second = await captureCanvas(page);
  check(
    `${label}: 1.5s 两次截图完全相同`,
    first.equals(second),
    `bytes ${first.length} / ${second.length}`,
  );
  writeFileSync(resolve(OUT, "reduced-motion-a.png"), first);
  writeFileSync(resolve(OUT, "reduced-motion-b.png"), second);
  report.shots.push({ name: "reduced-motion-a", file: "reduced-motion-a.png" });
  report.shots.push({ name: "reduced-motion-b", file: "reduced-motion-b.png" });

  await captureLocator(page, "[data-hero]", "hero-reduced-motion-1440-dark");
  await capture(page, "page-reduced-motion-1440-dark");
  // 轴倾角前后：reduced-motion 下不自转，两张图的唯一变量就是俯仰。
  // 默认 18°；把俯仰拖到 -6° 等价旧版 12°。
  await captureLocator(
    page,
    "[data-node-globe]",
    "tilt-18-after-1440-dark",
  );
  // 用合成 pointer 事件精确设置俯仰：不依赖鼠标坐标 / 页面滚动，
  // 在 reduced-motion 下拖拽仍然生效，前后两张图只有 pitch 不同。
  const dragPitch = (deltaPx) =>
    page.evaluate((dy) => {
      const disc = document.querySelector("[data-globe-disc]");
      if (!(disc instanceof HTMLElement)) return null;
      const rect = disc.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const fire = (type, y, buttons) => {
        disc.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 7,
            pointerType: "mouse",
            isPrimary: true,
            button: 0,
            buttons,
            clientX: cx,
            clientY: y,
          }),
        );
      };
      fire("pointerdown", cy, 1);
      fire("pointermove", cy + dy, 1);
      fire("pointerup", cy + dy, 0);
      return Number(
        document
          .querySelector("[data-node-globe]")
          ?.getAttribute("data-globe-pitch") ?? "NaN",
      );
    }, deltaPx);
  await dragPitch(-6 / 0.35);
  // draw() 在下一帧才把 pitch 写到 data 属性上；等一帧再读数。
  await page.waitForTimeout(120);
  const tiltPitch = await page.evaluate(() =>
    Number(
      document
        .querySelector("[data-node-globe]")
        ?.getAttribute("data-globe-pitch") ?? "NaN",
    ),
  );
  const tiltDeg = await page.evaluate(() =>
    Number(
      document
        .querySelector("[data-node-globe]")
        ?.getAttribute("data-globe-tilt-deg") ?? "NaN",
    ),
  );
  check(
    `1440/dark-reduced-motion: 轴倾角 18°，俯仰 -6° 等价旧版 12°（读数 ${tiltPitch}）`,
    tiltDeg === 18 && typeof tiltPitch === "number" && Math.abs(tiltPitch + 6) <= 0.6,
    JSON.stringify({ tiltDeg, tiltPitch }),
  );
  await captureLocator(
    page,
    "[data-node-globe]",
    "tilt-12-before-1440-dark",
  );
  // 拖回水平，后续节点采样 / 主题断言不受影响。
  await dragPitch(6 / 0.35);
  await page.waitForTimeout(120);
  // ---- 标记：白底细边 + 异常红边 + 离线红实心 ----
  const targets = ["JP", "CN", "KR", "HK", "IN"].map((country) => {
    const target = projectNode(country, metrics.disc, FACING_DEG);
    return {
      country: target.country,
      status: target.status,
      x: target.x,
      y: target.y,
      radius: target.nodeRadius,
    };
  });
  const sampled = await sampleCanvas(page, targets);
  report.metrics[`${label}-nodes`] = sampled;
  check(
    `${label}: 画布取样可用`,
    sampled !== null && sampled.samples.length === targets.length,
    JSON.stringify(sampled?.samples?.length),
  );
  if (sampled) {
    const { palette, samples } = sampled;
    check(
      `${label}: 白底与异常红来自 CSS token`,
      palette.fill[3] === 255 &&
        palette.abnormal[0] > 200 &&
        palette.abnormal[1] < 120 &&
        palette.stroke[3] === 255,
      JSON.stringify(palette),
    );
    for (const sample of samples) {
      const matches = (data, rgb) =>
        Math.abs(data[0] - rgb[0]) <= 10 &&
        Math.abs(data[1] - rgb[1]) <= 10 &&
        Math.abs(data[2] - rgb[2]) <= 10;
      if (sample.status === "offline") {
        check(
          `${label}: ${sample.country}（离线）是红色实心`,
          matches(sample.midPixel, palette.offline),
          JSON.stringify({ mid: sample.midPixel, expected: palette.offline }),
        );
      } else {
        // 聚合圆面是白底（暗色深底），数字在圆心，0.62r 处应命中填充色。
        check(
          `${label}: ${sample.country}（${sample.status}）圆面是白底 / 深底`,
          matches(sample.midPixel, palette.fill),
          JSON.stringify({ mid: sample.midPixel, expected: palette.fill }),
        );
      }
    }
    const jp = samples.find((sample) => sample.country === "JP");
    const cn = samples.find((sample) => sample.country === "CN");
    const kr = samples.find((sample) => sample.country === "KR");
    const hk = samples.find((sample) => sample.country === "HK");
    check(
      `${label}: 在线聚合描边灰、含异常聚合描边红`,
      jp.ring.join() === palette.stroke.join() &&
        cn.ring.join() === palette.abnormal.join() &&
        kr.ring.join() === palette.offline.join(),
      JSON.stringify({ jp: jp.ring, cn: cn.ring, kr: kr.ring }),
    );
    for (const sample of [jp, cn, kr, hk]) {
      const nominal = sample.nominalRadius * 2;
      check(
        `${label}: ${sample.country} 标记直径 ${sample.diameter}px 落在 14–18px（标称 ${nominal}px）`,
        sample.diameter >= 13 &&
          sample.diameter <= 19 &&
          nominal >= 14 &&
          nominal <= 18 &&
          Math.abs(sample.diameter - nominal) <= 3,
        JSON.stringify({ diameter: sample.diameter, nominal }),
      );
    }
  }

  // ---- 悬停 tooltip：全在线 / 部分离线 / 全离线各一张 ----
  const expectations = [
    {
      country: "JP",
      status: "online",
      label: zh.publicStatus.hero.globeStatusOnline,
      file: "tooltip-all-online-1440-dark",
    },
    {
      country: "CN",
      status: "partial",
      label: zh.publicStatus.hero.globeStatusPartial,
      file: "tooltip-partial-1440-dark",
    },
    {
      country: "KR",
      status: "offline",
      label: zh.publicStatus.hero.globeStatusOffline,
      file: "tooltip-all-offline-1440-dark",
    },
  ];
  for (const expectation of expectations) {
    const target = projectNode(expectation.country, metrics.disc, FACING_DEG);
    await hoverNode(page, target);
    const hovered = await measure(page);
    report.metrics[`${label}-tooltip-${expectation.country}`] = hovered.tooltip;
    check(
      `${label}: ${expectation.country} 悬停命中`,
      hovered.globeHovered === expectation.country,
      String(hovered.globeHovered),
    );
    check(
      `${label}: ${expectation.country} tooltip 状态 = ${expectation.status}`,
      hovered.tooltip?.status === expectation.status,
      JSON.stringify(hovered.tooltip),
    );
    check(
      `${label}: ${expectation.country} tooltip 状态 Badge = ${expectation.label}`,
      hovered.tooltip?.statusLine === expectation.label &&
        hovered.tooltip?.tone === expectation.status &&
        hovered.tooltip?.badge?.text === expectation.label,
      JSON.stringify({
        statusLine: hovered.tooltip?.statusLine,
        tone: hovered.tooltip?.tone,
        badge: hovered.tooltip?.badge,
      }),
    );
    check(
      `${label}: ${expectation.country} tooltip 状态行用中性色（离线可用红色）`,
      expectation.status === "offline"
        ? hovered.tooltip?.statusColor === hovered.palette.offline
        : hovered.tooltip?.statusColor === hovered.foreground,
      JSON.stringify({
        statusColor: hovered.tooltip?.statusColor,
        expected:
          expectation.status === "offline"
            ? hovered.palette.offline
            : hovered.foreground,
      }),
    );
    check(
      `${label}: ${expectation.country} tooltip 台数 = ${target.total}/${target.online}/${target.offline}`,
      typeof hovered.tooltip?.counts === "string" &&
        hovered.tooltip.counts.includes(String(target.total)) &&
        hovered.tooltip.counts.includes(String(target.online)) &&
        hovered.tooltip.counts.includes(String(target.offline)),
      JSON.stringify(hovered.tooltip?.counts),
    );
    const shownNames = Array.isArray(hovered.tooltip?.names)
      ? hovered.tooltip.names
      : [];
    check(
      `${label}: ${expectation.country} tooltip 最多 3 个节点名且都来自该国`,
      shownNames.length > 0 &&
        shownNames.length <= 3 &&
        shownNames.every((name) =>
          SERVERS.some(
            (server) =>
              server.name === name && server.country_code === expectation.country,
          ),
        ),
      JSON.stringify(shownNames),
    );
    check(
      `${label}: ${expectation.country} tooltip 标题 → 分隔线 → 台数 → 节点行`,
      hovered.tooltip?.separators === 1 &&
        typeof hovered.tooltip?.name === "string" &&
        hovered.tooltip.name.length > 0 &&
        hovered.tooltip?.counts !== null &&
        Array.isArray(hovered.tooltip?.nodes) &&
        hovered.tooltip.nodes.length === shownNames.length,
      JSON.stringify({
        separators: hovered.tooltip?.separators,
        name: hovered.tooltip?.name,
        counts: hovered.tooltip?.counts,
        nodes: hovered.tooltip?.nodes?.length,
      }),
    );
    check(
      `${label}: ${expectation.country} tooltip 数字 tabular-nums`,
      hovered.tooltip?.countsNumeric?.fontVariantNumeric === "tabular-nums",
      JSON.stringify(hovered.tooltip?.countsNumeric),
    );
    check(
      `${label}: ${expectation.country} 每个节点行都有名称 / 延迟 / 状态`,
      hovered.tooltip?.nodes?.every(
        (node) =>
          typeof node.name === "string" &&
          node.name.length > 0 &&
          typeof node.latency === "string" &&
          /(?:\d+ ms|—)/.test(node.latency) &&
          typeof node.state === "string" &&
          node.state.length > 0 &&
          ["online", "partial", "offline"].includes(node.status) &&
          node.fontSize === "11px",
      ),
      JSON.stringify(hovered.tooltip?.nodes),
    );
    check(
      `${label}: ${expectation.country} tooltip 轻阴影、popover 表面`,
      hovered.tooltip?.surface?.backgroundColor ===
        hovered.tooltip?.surface?.popover &&
        typeof hovered.tooltip?.surface?.boxShadow === "string" &&
        !/0px (10|15|20|25)px/.test(hovered.tooltip.surface.boxShadow),
      JSON.stringify(hovered.tooltip?.surface),
    );
    check(
      `${label}: ${expectation.country} tooltip 国家名是本地化名称`,
      typeof hovered.tooltip?.name === "string" &&
        hovered.tooltip.name.length > 0 &&
        hovered.tooltip.name !== expectation.country,
      JSON.stringify(hovered.tooltip?.name),
    );
    await captureLocator(page, "[data-hero]", expectation.file);
  }
  // 全离线国家（KR）的 tooltip 应该把离线节点排在前面（topNames 口径）。
  const krTooltip = report.metrics[`${label}-tooltip-KR`];
  check(
    `${label}: 全离线国家的 tooltip 列出节点名`,
    Array.isArray(krTooltip?.names) && krTooltip.names.length > 0,
    JSON.stringify(krTooltip?.names),
  );

  // 离开球面：tooltip 收起。
  await page.mouse.move(5, 5);
  await page.waitForFunction(
    () => document.querySelector("[data-globe-tooltip]") === null,
    null,
    { timeout: 5_000 },
  );
  check(`${label}: 指针离开后 tooltip 收起`, true);

  // 没有点击行为：点一下不跳转、不弹窗。
  const beforeUrl = page.url();
  const jp = projectNode("JP", metrics.disc, FACING_DEG);
  await page.mouse.click(jp.x, jp.y);
  await page.waitForTimeout(160);
  const clicked = await page.evaluate(
    () => ({
      dialog: document.querySelector('[role="dialog"]') !== null,
      tooltip: document.querySelector("[data-globe-tooltip]") !== null,
    }),
  );
  check(
    `${label}: 点击不产生跳转 / 弹窗`,
    page.url() === beforeUrl && clicked.dialog === false,
    JSON.stringify({ url: page.url(), ...clicked }),
  );

  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/** 英文页：图例与 tooltip 标签都要有英文。 */
async function runEnglish(browser, base) {
  const label = "1440/en";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    reducedMotion: "reduce",
    locale: "en",
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  assertCommon(label, metrics, HINT_ARIA_EN);
  check(
    `${label}: 英文页 \`?\` 同样无可见文案`,
    metrics.hint.visibleText === "",
    JSON.stringify({ text: metrics.hint.visibleText }),
  );
  await captureLocator(page, "[data-hero]", "hero-1440-dark-en");
  await checkHintTooltip(
    page,
    label,
    HINT_EN,
    LEGEND_EN,
    "hint-tooltip-1440-dark-en",
  );

  const cn = projectNode("CN", metrics.disc, FACING_DEG);
  await hoverNode(page, cn);
  const hovered = await measure(page);
  report.metrics[`${label}-tooltip`] = hovered.tooltip;
  check(
    `${label}: 英文 tooltip 用 Total / Online / Offline`,
    typeof hovered.tooltip?.counts === "string" &&
      /Total/.test(hovered.tooltip.counts) &&
      /Online/.test(hovered.tooltip.counts) &&
      /Offline/.test(hovered.tooltip.counts),
    JSON.stringify(hovered.tooltip?.counts),
  );
  check(
    `${label}: 英文国家名`,
    hovered.tooltip?.name === "China",
    JSON.stringify(hovered.tooltip?.name),
  );
  await captureLocator(page, "[data-hero]", "tooltip-partial-1440-dark-en");

  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/** 断点之间的横向溢出（1280 / 1024 / 768）。 */
async function runOverflow(browser, base) {
  for (const width of [1280, 1024, 768]) {
    const label = `${width}/overflow`;
    const { page, context, consoleErrors } = await openPage(browser, base, {
      width,
      height: 900,
      theme: "dark",
      reducedMotion: "reduce",
      locale: "zh-CN",
    });
    const metrics = await measure(page);
    report.metrics[label] = metrics;
    check(
      `${label}: 没有横向溢出`,
      metrics.scrollWidth <= width + 1 &&
        metrics.bodyScrollWidth <= width + 1,
      JSON.stringify({
        scrollWidth: metrics.scrollWidth,
        bodyScrollWidth: metrics.bodyScrollWidth,
      }),
    );
    check(
      `${label}: 迷你图仍在`,
      metrics.sparklines.length === 4 &&
        metrics.sparklines.every((line) => line.height > 0 && line.width > 0),
      JSON.stringify(metrics.sparklines.map((line) => [line.width, line.height])),
    );
    assertHeadlineCounts(label, metrics);
    assertRegionBar(label, metrics);
    // 中间断点也展开地区分布行末的提示浮层：浮层必须收窄后仍落在视口内。
    await checkHintTooltip(page, label, HINT_ZH, LEGEND_ZH, null);
    if (width >= 1024) {
      const overlap =
        metrics.card !== null && metrics.stage !== null
          ? Number((metrics.card.right - metrics.stage.left).toFixed(2))
          : null;
      check(
        `${label}: 卡片与地球重叠 ${overlap ?? "—"}px（32–48px）`,
        overlap !== null && overlap >= 32 && overlap <= 48,
        JSON.stringify({
          card: metrics.card,
          stage: metrics.stage,
          overlap,
        }),
      );
    }
    check(
      `${label}: 无 console 错误`,
      consoleErrors.length === 0,
      consoleErrors.join(" | ") || "none",
    );
    await context.close();
  }
}

/**
 * 空数据：`series` 全 null + 没有 24h 采样，四张迷你图同时进空态。
 *
 * 断言整张卡片只出现一次「数据收集中」，位置在图表右下角；其余空图只有
 * 极淡虚线基线。tooltip / aria-label 保持不变。
 */
async function runEmpty(browser, base, { width, height, theme }) {
  const label = `${width}/${theme}/empty`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
    reducedMotion: "no-preference",
    locale: "zh-CN",
    status: EMPTY_STATUS,
    waitForEmpty: true,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;

  const emptyText = zh.publicStatus.hero.chartEmpty;
  check(
    `${label}: 四张迷你图都进空态`,
    metrics.sparklines.length === 4 &&
      metrics.sparklines.every((chart) => chart.state === "empty"),
    JSON.stringify(metrics.sparklines.map((chart) => chart.state)),
  );
  check(
    `${label}: 空态提示在全卡最多出现一次`,
    metrics.emptyLabelCount === 1 &&
      metrics.emptyHintAttr === "latency" &&
      metrics.sparklines.filter((chart) => chart.emptyHint === "true")
        .length === 1,
    JSON.stringify({
      labels: metrics.emptyLabelCount,
      marker: metrics.emptyHintAttr,
      hints: metrics.sparklines.map((chart) => chart.emptyHint),
    }),
  );
  const hintChart = metrics.sparklines.find(
    (chart) => chart.emptyHint === "true",
  );
  const hintLabel = metrics.emptyLabels[0];
  check(
    `${label}: 提示是同一句「${emptyText}」`,
    hintLabel?.text === emptyText,
    JSON.stringify(hintLabel),
  );
  check(
    `${label}: 提示只占图表右下角`,
    hintChart !== undefined &&
      hintLabel !== undefined &&
      Math.abs(hintLabel.right - hintChart.right) <= 2 &&
      Math.abs(hintLabel.bottom - hintChart.bottom) <= 2 &&
      hintLabel.width <= hintChart.width * 0.8 &&
      hintLabel.left > hintChart.left + hintChart.width / 3,
    JSON.stringify({ chart: hintChart, label: hintLabel }),
  );
  check(
    `${label}: 四张图都保留底部虚线基线`,
    metrics.emptyBaselineCount === 4,
    String(metrics.emptyBaselineCount),
  );
  check(
    `${label}: 空图 aria-label 不变`,
    metrics.sparklines.every((chart) => chart.aria === emptyText),
    JSON.stringify(metrics.sparklines.map((chart) => chart.aria)),
  );

  await captureLocator(page, "[data-hero]", `empty-hero-${width}-${theme}`);
  if (width < 1024) {
    await capture(page, `empty-page-${width}-${theme}`, { fullPage: true });
  } else {
    await capture(page, `empty-viewport-${width}-${theme}`);
  }
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * tooltip 上限：一个大洲 12 个国家 → 8 行 + 「+4」，每行仍有国旗 / 迷你条。
 */
async function runRegionRowLimit(browser, base) {
  const label = "1440/dark/region-limit";
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width: 1440,
    height: 900,
    theme: "dark",
    reducedMotion: "no-preference",
    locale: "zh-CN",
    status: MANY_STATUS,
    expectedNodes: MANY_NODES.length,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;
  check(
    `${label}: 12 个亚洲国家聚成一段`,
    metrics.segments.length === 1 &&
      MANY_GROUPS.length === 1 &&
      metrics.segments[0].continent === MANY_GROUPS[0].continent &&
      metrics.segments[0].total === MANY_GROUPS[0].total,
    JSON.stringify({
      groups: MANY_GROUPS.map((group) => [group.continent, group.total]),
      segments: metrics.segments.map((segment) => [
        segment.continent,
        segment.total,
      ]),
    }),
  );
  check(
    `${label}: 单段占满条宽`,
    metrics.regionBar !== null &&
      Math.abs(metrics.segments[0].width - metrics.regionBar.width) <= 1,
    JSON.stringify({ bar: metrics.regionBar, segment: metrics.segments[0] }),
  );

  const segment = page.locator("[data-region-segment]").first();
  await segment.hover();
  await page.waitForSelector("[data-region-detail]", { timeout: 3_000 });
  const limit = await page.locator("[data-region-detail]").evaluate((element) => {
    const rows = [...element.querySelectorAll("[data-region-detail-row]")];
    return {
      rowCount: rows.length,
      rows: rows.map((row) => ({
        country: row.getAttribute("data-region-detail-country"),
        flag: row.querySelector("[data-region-flag]") !== null,
        miniFill: row.querySelector("[data-region-mini-fill]")
          ? parseFloat(
              row.querySelector("[data-region-mini-fill]").style.width,
            )
          : null,
        online: Number(row.getAttribute("data-region-detail-online")),
        total: Number(row.getAttribute("data-region-detail-total")),
      })),
      more:
        element.querySelector("[data-region-detail-more]")?.textContent ?? null,
      overflow: Number(
        element.querySelector("[data-region-detail-more]")
          ?.getAttribute("data-region-detail-overflow") ?? 0,
      ),
    };
  });
  report.metrics[`${label}-limit`] = limit;
  check(
    `${label}: 明细最多 8 行，其余折成 +4`,
    limit.rowCount === 8 &&
      MANY_GROUPS[0].countries.length === 12 &&
      limit.more === "+4" &&
      limit.overflow === 4,
    JSON.stringify(limit),
  );
  check(
    `${label}: 8 行都有国旗与迷你条`,
    limit.rows.every(
      (row) =>
        row.flag &&
        row.miniFill !== null &&
        Math.abs(row.miniFill - (row.online / row.total) * 100) <= 1,
    ),
    JSON.stringify(limit.rows),
  );

  const detailBox = await page
    .locator("[data-region-detail]")
    .boundingBox();
  const barBox = await page
    .locator('[data-slot="hero-region-distribution"]')
    .boundingBox();
  if (detailBox !== null && barBox !== null) {
    const x = Math.max(0, Math.min(barBox.x, detailBox.x) - 12);
    const y = Math.max(0, detailBox.y - 12);
    const right = Math.min(
      page.viewportSize()?.width ?? 1440,
      Math.max(barBox.x + barBox.width, detailBox.x + detailBox.width) + 12,
    );
    const bottom = Math.min(
      page.viewportSize()?.height ?? 900,
      Math.max(barBox.y + barBox.height, detailBox.y + detailBox.height) + 12,
    );
    await page.screenshot({
      path: resolve(OUT, "region-overflow-1440-dark.png"),
      animations: "disabled",
      clip: {
        x,
        y,
        width: Math.max(1, right - x),
        height: Math.max(1, bottom - y),
      },
    });
    report.shots.push({
      name: "region-overflow-1440-dark",
      file: "region-overflow-1440-dark.png",
    });
  }
  await page.mouse.move(5, 5);
  await page.waitForTimeout(200);
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

/**
 * 只有三个大洲（亚洲 / 欧洲 / 北美洲）：条宽按 4 : 2 : 2 的节点占比切分，
 * 3 个段各自的标签全显示；1440 / 390 都只量段宽比例，不套用旧的等宽 chip 断言。
 */
async function runThreeRegions(browser, base, { width, height, theme }) {
  const label = `${width}/${theme}/three-regions`;
  const { page, context, consoleErrors } = await openPage(browser, base, {
    width,
    height,
    theme,
    reducedMotion: "no-preference",
    locale: "zh-CN",
    status: THREE_STATUS,
    expectedNodes: THREE_NODES.length,
  });
  const metrics = await measure(page);
  report.metrics[label] = metrics;

  const segments = metrics.segments;
  const bar = metrics.regionBar;
  check(
    `${label}: 正好三个大洲、没有其它段`,
    segments.length === 3 &&
      THREE_SEGMENTS.length === 3 &&
      segments.every(
        (segment, index) =>
          segment.continent === THREE_GROUPS[index].continent,
      ),
    JSON.stringify({
      rendered: segments.map((segment) => segment.continent),
      expected: THREE_GROUPS.map((group) => group.continent),
    }),
  );
  check(
    `${label}: 段宽比例 = 4 : 2 : 2（误差 ≤1%）`,
    bar !== null &&
      segments.every(
        (segment, index) =>
          Math.abs(segment.width / bar.width - THREE_SEGMENTS[index].share) <=
          0.01,
      ),
    JSON.stringify(
      segments.map((segment, index) => [
        segment.continent,
        Number((segment.width / bar.width).toFixed(4)),
        Number(THREE_SEGMENTS[index].share.toFixed(4)),
      ]),
    ),
  );
  check(
    `${label}: 3 个大洲标签全部常驻`,
    metrics.labels.length === 3 &&
      metrics.labels.every(
        (item, index) =>
          item.continent === THREE_GROUPS[index].continent &&
          (item.text ?? "").includes(
            `${THREE_GROUPS[index].online}/${THREE_GROUPS[index].total}`,
          ),
      ),
    JSON.stringify(metrics.labels.map((item) => [item.continent, item.text])),
  );
  check(
    `${label}: 堆叠条铺满内容宽度`,
    bar !== null &&
      Math.abs(
        segments.reduce((sum, segment) => sum + segment.width, 0) - bar.width,
      ) <= 1,
    JSON.stringify({ bar, widths: segments.map((segment) => segment.width) }),
  );

  await captureLocator(
    page,
    '[data-slot="hero-region-distribution"]',
    `three-regions-${width}-${theme}`,
  );
  await captureLocator(page, "[data-hero]", `three-hero-${width}-${theme}`);
  check(
    `${label}: 无 console 错误`,
    consoleErrors.length === 0,
    consoleErrors.join(" | ") || "none",
  );
  await context.close();
}

DIST = await snapshotDist();
const { server: staticServer, port } = await startStaticServer();
const BASE = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  // headless + GPU 合成器在本机会让 CSS 过渡 / rAF tween 停在首帧；
  // 软件光栅化下 hover 与 600ms 聚焦动画都能正常落定，截图也更确定。
  args: ["--disable-gpu"],
});

try {
  for (const scenario of [
    { width: 1440, height: 900, theme: "dark" },
    { width: 1440, height: 900, theme: "light" },
    { width: 390, height: 844, theme: "dark" },
    { width: 390, height: 844, theme: "light" },
  ]) {
    await runViewport(browser, BASE, scenario);
  }
  await runStatic(browser, BASE);
  await runHeadlineBreath(browser, BASE, "dark");
  await runHeadlineBreath(browser, BASE, "light");
  await runHeadlineReducedMotion(browser, BASE);
  for (const scenario of [
    { width: 1440, height: 900, theme: "dark" },
    { width: 1440, height: 900, theme: "light" },
    { width: 390, height: 844, theme: "dark" },
    { width: 390, height: 844, theme: "light" },
  ]) {
    await runHeadlineVerdicts(browser, BASE, {
      ...scenario,
      status: PUBLIC_STATUS,
      verdict: "partial",
      name: "partial",
    });
    await runHeadlineVerdicts(browser, BASE, {
      ...scenario,
      status: CALM_STATUS,
      verdict: "all-online",
      name: "normal",
    });
    await runHeadlineVerdicts(browser, BASE, {
      ...scenario,
      status: ALL_OFFLINE_STATUS,
      verdict: "all-offline",
      name: "offline",
    });
    await runHeadlineVerdicts(browser, BASE, {
      ...scenario,
      status: LOW_AVAILABILITY_STATUS,
      verdict: "partial",
      name: "low",
      expectedLow: 5,
    });
  }
  await runFadeCloseup(browser, BASE, "dark");
  await runFadeCloseup(browser, BASE, "light");
  for (const theme of ["dark", "light"]) {
    for (const width of [1440, 390]) {
      await runAvailabilityTones(browser, BASE, theme, width);
    }
  }
  await runEnglish(browser, BASE);
  await runOverflow(browser, BASE);
  for (const scenario of [
    { width: 1440, height: 900, theme: "dark" },
    { width: 1440, height: 900, theme: "light" },
    { width: 390, height: 844, theme: "dark" },
    { width: 390, height: 844, theme: "light" },
  ]) {
    await runEmpty(browser, BASE, scenario);
    await runThreeRegions(browser, BASE, scenario);
    await runAllOffline(browser, BASE, scenario);
  }
  await runRegionRowLimit(browser, BASE);
} finally {
  await browser.close();
  staticServer.close();
  rmSync(DIST, { recursive: true, force: true });
}

const failed = report.checks.filter((item) => !item.ok);
writeFileSync(
  resolve(OUT, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const wide = report.metrics["1440/dark"];
const fadeDark = report.metrics["1440/dark-fade"];
const fadeLight = report.metrics["1440/light-fade"];
const fade = report.metrics["1440/dark-fade"];
const fadeNarrowDark = report.metrics["390/dark-fade"];
const fadeNarrowLight = report.metrics["390/light-fade"];
const minRatio = (readings) =>
  readings.length > 0
    ? Math.min(...readings.map((reading) => reading.ratio)).toFixed(2)
    : "—";
const labelReading = (theme) => {
  const values = theme?.labels ?? [];
  const worst = values.reduce(
    (low, label) => (label.ratio < low.ratio ? label : low),
    values[0] ?? { text: "—", ratio: Number.NaN },
  );
  return `${worst.text} ${worst.ratio}:1`;
};
const trafficReading = (theme) => {
  const values = theme?.traffic ?? [];
  const worst = values.reduce(
    (low, part) => (part.ratio < low.ratio ? part : low),
    values[0] ?? { name: "—", ratio: Number.NaN },
  );
  return `${worst.name} ${worst.ratio}:1`;
};
const nodeSamples = report.metrics["1440/reduced-motion-nodes"]?.samples ?? [];
const nodeReading = (country) => {
  const sample = nodeSamples.find((item) => item.country === country);
  return sample
    ? `半径 ${Math.round(sample.nominalRadius * 100) / 100}px / 标称直径 ${
        Math.round(sample.nominalRadius * 200) / 100
      }px / 取样 ${sample.diameter}px`
    : "—";
};
writeFileSync(
  resolve(OUT, "README.md"),
  `# 页头栅格 + 点阵地球 + 地区堆叠条验收 / Hero grid, globe, region stack

**中文**：探针页（\`/status\`）页头与服务器列表共用同一套栅格
（\`grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4\`）。KPI 卡片占
3 列（xl）/ 2 列（lg、sm），再向右多占 **${CARD_EXTEND_PX}px**（\`lg:-mr-14\`），
越过 16px 栏距后**压住球区左缘 ${CARD_OVERLAP_PX}px**（地球本身约 17px）；地球占最后 1 列、定尺 240×240 居中、
宽 **${wide?.disc?.width ?? GLOBE_1440}px**。卡片背景 0–58% 实色，58% → 78%
平滑降到 70% 卡片色，78% → 92% 降到 30%，100% 全透明；1px 边框改由
\`::before\` 描边并加 60% → 100% 的水平遮罩，右端没有硬线。卡片里的四列
KPI 前三列等分、流量列 1.18 倍铺满内容宽度，列距 40px，趋势图随列宽变长。
地球不套卡片；球体是真正的球：**左上 35% / 28% 径向渐变**（亮色
\`#FFFFFF → #F3F5FB → #E3E8F4\`，暗色低亮版本 \`#1B2230 → #151B26 → #0C1018\`）、
右下暗 / 左上亮的**双向内阴影**、\`0 24px 40px -24px rgba(71,85,130,.35)\`
柔和落影，左上一圈很淡的白色高光椭圆（亮色 opacity 0.5）。球缘**没有 1px
均匀描边**，只靠内阴影「上亮下淡」收边；点阵不套 mask。球下方另有一层
模糊 24px、透明度 0.1（暗色 0.12）的淡椭圆落影，绝对定位、不改变页头高度。
\`<lg\` 时地球落到卡片下方：390 下 200px，\`sm\` 起 240px。
四列 KPI 之间在 ≥md 时各有 1 条 **1px** 的 \`border/60\` 伪元素竖线（共 3 条，
高度 = 统计区高度，不贯穿标题行 / 地区分布），390 堆叠时完全隐藏。

卡片右缘的像素扫描（1440 亮 / 暗、390 亮 / 暗，隐藏地球后逐列比对）：
1440 最大相邻色差 **${fadeDark?.edge?.maxEdgeDelta ?? 0} / ${fadeLight?.edge?.maxEdgeDelta ?? 0}**，
390 **${fadeNarrowDark?.edge?.maxEdgeDelta ?? 0} / ${fadeNarrowLight?.edge?.maxEdgeDelta ?? 0}**；
最长连续「1px 边线」**${fadeDark?.edge?.longestRun ?? 0}px**（四档都是 0）。
卡片—地球交界（card.right）±40px 内相邻列最大色差：暗
**${fadeDark?.seam?.maxDelta ?? 0}**、亮 **${fadeLight?.seam?.maxDelta ?? 0}**（要求 ≤2）。
渐隐区里的大洲标签文字最低对比度：暗 **${labelReading(fadeDark)}**、亮
**${labelReading(fadeLight)}**；流量数值 / 单位 / 副行 / delta 最低：暗
**${trafficReading(fadeDark)}**、亮 **${trafficReading(fadeLight)}**。
可见交界处的 3x 特写：\`fade-seam-1440-dark.png\` / \`fade-seam-1440-light.png\`。

节点按国家 / 地区聚合，一个国家只画一盏灯：**白底 + 深灰细边**（暗色
深底浅边），直径 **14–18px**、数字 **11px**（1 台不写数字）；**含离线 /
降级的聚合把描边换成红色**，无异常保持灰色，**离线单点仍是红色实心**（全图
唯一实心彩色）。靠近球缘的标记按 \`cos\` 角缩小到 0.7×、淡到 0.55×、纵向
压扁到 0.8×；外面垫一圈 **opacity 0.15** 的贴面底圈。陆地点阵是中性的：
暗色浅灰蓝、亮色 **#64748B**，透明度夹在 **0.25–0.7**（球心 0.7、球缘
0.25），点大小与透明度按到球心距离余弦衰减，再叠一层左上 → 右下的极轻
明暗（亮面略实、暗面略淡）；6847 点采样与聚合逻辑不变。球轴固定倾斜
**18°**（北半球略朝观众，纬线呈弧形），投影 / 拖拽 / 自转 / 命中共用同一个
tilt。自转 **0.08 rad/s**（约 78.5 秒一圈），首帧面向节点最多的大洲。悬停
给出国家名 + 状态 Badge、极淡分隔线、总 / 在线 / 离线与最多 3 个节点的
**名称 / 延迟 / 状态**，没有点击行为。图例说明入口是「地区分布」第一行行末
的 **24px 圆形 \`?\`** 按钮（ghost、muted 图标、无可见文案），右缘与地区分布
行对齐，不再压在地球点阵上；悬停 / 键盘聚焦才展开 tooltip，逐行给出
**白底 = 在线 / 红边 = 异常 / 红点 = 离线**三态。390 同样 24px。

可用率颜色只表达「异常才红」：**≥95% 用前景色**（98.96% 这种轻微异常
不再占用 amber）、**90–95% 用 warning**、**<90% 用 destructive**；与
\`statusHeadline.lowAvailability\`（<95%）同一把尺子。

KPI 上方是状态行：**定性标签**（图标 + 一句话：部分节点异常 / 全部正常 /
全部离线，淡色底 + 同色文字）后跟 **分色计数**（\`在线 / 降级 / 离线\`，
三项计数常驻、含 0）。重做后**没有胶囊外壳、没有分隔线、没有状态点**，
也没有旧的在线占比比例条（DOM 里断言其不存在）；低可用率「N 台可用率偏低」
是「24h 可用率」数字**右侧同行**的 11px muted 副标（warning 小点），
不再作为状态行里的红色徽章。

KPI 下方是「地区分布」，**文字与条彻底分离**：第一行是标题 + 图例
tags（\`▢ 亚洲 10/13  ▢ 北美 0/1 3 离线  ▢ 其他 0/1\` 这种形态：中性色块 +
名称 + 在线/总数，只有该大洲确有离线 / 降级时追加 \`N 离线\` / \`N 降级\`
小字），tag 宽度由内容决定，不再按段宽对齐，390 下自然换行、不压条也不溢出；
第二行才是 **4px 高**、整宽、圆角的堆叠条。条按节点数降序排列，每段宽度 =
该大洲节点占比（误差 ≤1%），段色 = **品牌色阶**（\`--primary\` 的
0.85 / 0.65 / 0.5 / 0.38 / 0.26 / 0.18，按段序递减；整条不出现红 / 橙），
健康状态只由 tags 的小字和 tooltip 表达，图例里**不再有状态圆点**；
段间 **2px** 背景色缝；没有节点的大洲不进聚合、不占宽度，没有国家代码的节点归到
「其他」。图例 tags 与段双向联动：悬停 tag 高亮对应段，悬停段高亮对应 tag；
键盘聚焦某段时该段提亮、其余段压到 **0.35**，对应 tag 加粗提亮，tooltip
从「每个大洲一行」切换成该大洲的国家明细。两种行都是「名称左、数字右
（tabular-nums）、**3px** 迷你条压在数字下方」，迷你条底槽 \`bg-muted\`、
按在线比例填充，最多 8 行，其余 \`+N\`。
段只读，没有点击；悬停或聚焦某段时，右上角地球在 **600ms** 内以
\`ease-out\` 转到该大洲有节点国家的 **加权中心**（按各国节点数加权，质心取自
世界地图数据），自转暂停；该大洲之外的点阵 / 节点压暗到 **0.45**。移开
指针或失焦后恢复自转并取消变暗。拖动期间段聚焦不生效（拖动优先）。

悬停条本身（不是某一段）时 tooltip 回到「每个大洲一行」；每行都有国旗 /
中性地球、大洲名、\`在线/总数\` 和一条按在线比例填充的迷你条。fixture 之外
另有一组 12 个亚洲国家的数据，验证明细只画 **8 行**、第 9 个起折成 \`+N\`
（\`region-overflow-1440-dark.png\`）。

空数据（\`series\` 三条数组全 null、没有 24h 采样桶）时，四张迷你图都只画
底部极淡虚线基线；整张卡片只在第一张空图（平均延迟）的右下角写一次
\`数据收集中\`，其余三列保持纯基线，\`aria-label\` 与 tooltip 不变。

\`\`\`
1440（同一套 4 列栅格）
┌─────────────────────────────────────────────────┐┌───────────────┐
│ KPI 卡片：3 列（1010px）+ 向右 56px 渐隐          ││               │
│ 结论 + 最高负载 · 四列等分 / 40px 列距           ││ 点阵地球 240px │
│ 地区分布  ▢ 亚洲 12/13 ▢ 欧洲 4/4 …        ?    ││               │
│ ▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰ 4px 条（整宽）      ││               │
└─────────────────────────────────────────────────┘└───────────────┘
              └─ 卡片尾部压住球区左缘 40px（地球本身 17px，无硬线）─┘

390：KPI 卡片满宽（右缘同样渐隐）→ 四块 KPI 堆叠 → 地区分布（标题一行 / 标签换行 / 4px 条）→ 地球 200px 居中
\`\`\`

**English**: The probe header now shares the server-list grid
(\`grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4\`). The KPI card spans
three columns at xl (two at lg/sm) and reaches **${CARD_EXTEND_PX}px** further
right (\`lg:-mr-14\`), crossing the 16px gutter to overlap the globe's left edge
by **${CARD_OVERLAP_PX}px** into the globe stage (about 17px over the globe
itself); the globe owns the last column at a fixed 240×240, centred, and stays
**${wide?.disc?.width ?? GLOBE_1440}px** wide. The card surface is solid to 58%,
eases to 70% card colour at 78% and 30% at 92%, and is fully transparent at 100%;
its 1px border is now a \`::before\` stroke masked from 60% to 100%, so the right
end has no hard line. The first three KPI tracks split the card's content width
evenly and the traffic track is 1.18× wide, with a 40px gutter; the trend charts
stretch with them. The globe keeps no card surface or border. The sphere is a real sphere with a
**radial gradient at 35% / 28%** (light \`#FFFFFF → #F3F5FB → #E3E8F4\`, dark
\`#1B2230 → #151B26 → #0C1018\`), **two inner shadows** (dark bottom-right,
light top-left), a soft \`0 24px 40px -24px rgba(71,85,130,.35)\` drop shadow and
a very faint white highlight ellipse at the top-left (light opacity 0.5). There
is **no 1px uniform rim**; the edge is closed only by the top-lit inner shadow,
and the dot canvas is **not masked**. A separate blurred ellipse (24px blur,
0.1 light / 0.12 dark) sits under the sphere, absolutely positioned so the hero
height does not change. Below \`lg\` it drops under the card: 200px at 390 and
240px from \`sm\`.

Right-edge pixel scan (1440 light / dark and 390 light / dark, with the globe
hidden): max adjacent channel delta **${fadeDark?.edge?.maxEdgeDelta ?? 0} /
${fadeLight?.edge?.maxEdgeDelta ?? 0}** at 1440 and
**${fadeNarrowDark?.edge?.maxEdgeDelta ?? 0} /
${fadeNarrowLight?.edge?.maxEdgeDelta ?? 0}** at 390; the longest run of a 1px
line is **${fadeDark?.edge?.longestRun ?? 0}px** (0 at every viewport). Within
±40px of the card–globe seam the max adjacent-column delta is
**${fadeDark?.seam?.maxDelta ?? 0}** dark / **${fadeLight?.seam?.maxDelta ?? 0}**
light (target ≤2). The 3x seam close-ups are
\`fade-seam-1440-{dark,light}.png\`.
Lowest region-label contrast in the fade: dark **${labelReading(fadeDark)}**, light
**${labelReading(fadeLight)}**; lowest traffic value / unit / total / delta
contrast: dark **${trafficReading(fadeDark)}**, light **${trafficReading(fadeLight)}**.

Nodes aggregate by country / region: one lamp per country. **Online markers are
a white disc with a thin slate ring** (dark surface / light ring in dark mode),
**14–18px** in diameter with **11px** numbers (no number for a single node);
**an aggregate containing offline / degraded nodes switches its ring to red**,
while a healthy aggregate stays grey; **an offline single node stays a solid red
disc** (the only solid colour on the globe). Near the limb the marker shrinks to
0.7×, fades to 0.55× and squashes to 0.8× by \`cos\` angle, with a
**0.15-opacity** surface halo behind it. The land field is neutral: light
grey-blue in dark mode, **#64748B** in light mode, with alpha clamped to
**0.25–0.7** (0.7 at the centre, 0.25 at the rim); size and opacity fall off as a
cosine of the distance from the sphere centre, plus a very light top-left →
bottom-right light (lit side a little stronger, dark side a little fainter). The
6847-sample field and its aggregation are unchanged. The axis is fixed at
**18°** (north hemisphere slightly toward the viewer, latitude lines curved);
projection, drag, spin and hit-testing share the same tilt. Auto-spin is
**0.08 rad/s** (about 78.5s per turn) from a first frame facing the busiest
continent. Hovering shows the country name, a status Badge, a hairline
separator, total / online / offline and up to three nodes with
**name / latency / status**, with no click. The legend hint is a **24px round
\`?\`** at the end of the region-distribution row (ghost, muted icon, no visible
copy), right-aligned with that row and no longer over the globe dots. Hover or
keyboard focus opens the tooltip listing **white = online / red ring = issue /
red = offline**; it stays 24px at 390.

Availability colour only signals a real problem: **≥95% uses the foreground
colour** (a 98.96% blip no longer takes amber), **90–95% is warning**, and
**<90% is destructive** — the same threshold as
\`statusHeadline.lowAvailability\` (<95%).

Above the KPIs sits the status row: a **verdict label** (icon + one sentence:
partly degraded / all normal / all offline, tinted surface + same-hue text)
followed by the **colour-coded counts** (online / degraded / offline, with the
all three counts stay visible even at 0). After the rework there is **no capsule
shell, no separator and no status dot**, and the old online-ratio bar is gone
(asserted absent from the DOM). The "N with low availability" note is now an
11px muted note **beside the uptime percentage on the same baseline** (warning
dot), not a red badge inside the status row.

A "Regions" block fills the card's lower blank and aggregates by continent.
**Text and bar are fully separated**: the first row is the title plus legend tags
(\`▢ Asia 10/13  ▢ N. Am. 0/1 3 offline  ▢ Other 0/1\`: a neutral swatch + name +
online/total, with an \`N offline\` / \`N degraded\` note only when that continent
actually has one), sized by their content and never
aligned to segment widths; at 390 they wrap naturally without covering the bar
or overflowing. The second row is the **4px** rounded, full-width stacked bar,
sorted by node count, each segment's width equal to that continent's node share
(≤1% error), coloured only by the **--primary ramp** (0.85 / 0.65 / 0.5 /
0.38 / 0.26 / 0.18 by node-count rank; no red or orange in the bar). Health stays
in the legend's small notes and in the tooltip — the legend no longer draws
status dots; the bar uses **2px** background-coloured seams;
continents without nodes never enter the aggregation and take no width, and
nodes without a country code fall under "Other". Tags and segments link both
ways: hovering a tag highlights its segment and hovering a segment highlights
its tag. Hovering or keyboard-focusing a segment brightens it, dims every
other segment to **0.35**, bolds/brightens its tag, and switches
the tooltip from one row per continent to that continent's country breakdown;
both row types put the name left, tabular numbers right and a **3px** mini bar
(bg-muted track) directly under the numbers, capped at 8 rows with the rest as
\`+N\`. Segments are read-only and have
no click; hovering or focusing one turns the globe to that continent's
**node-weighted centre** in **600ms** with an ease-out curve and pauses
auto-spin; every other continent's dots / nodes dim to **0.45**. Leaving the
segment or blurring resumes the spin and removes the dim. While dragging,
segment focus is ignored (drag wins).

Hovering the bar itself (not a segment) returns the tooltip to one row per
continent, each with a flag / neutral globe, the continent name,
\`online/total\` and a mini bar filled by the online ratio. A separate fixture
with 12 Asian countries proves the breakdown draws only **8 rows** and folds the
rest into \`+N\` (\`region-overflow-1440-dark.png\`).

With an all-null series (and no 24h buckets) all four mini charts draw only a
faint dashed bottom baseline. The card writes \`Collecting data\` once, at the
bottom-right of the first empty chart (latency); the other three stay baseline
only, and \`aria-label\` / tooltips are unchanged.

## 读数 / Readings (1440)

| 项目 / Item | 值 / Value |
|---|---|
| 地球直径 / globe diameter | ${wide?.disc?.width ?? GLOBE_1440} × ${wide?.disc?.height ?? GLOBE_1440} px |
| 页头高度 / hero height | ${wide?.hero?.height ?? GLOBE_1440} px（= ${HERO_MAX_HEIGHT}） |
| KPI 卡片 / KPI card | ${wide?.card?.width ?? 1010} × ${wide?.card?.height ?? 240} px |
| 卡片 / 地球底边 / card ↔ globe bottom | ${wide?.card?.bottom ?? "—"} / ${wide?.frame?.bottom ?? "—"} px（差 ${wide?.card && wide?.frame ? Math.abs(wide.card.bottom - wide.frame.bottom) : "—"}） |
| 卡片→工具栏 / card → toolbar | ${wide?.toolbar && wide?.card ? Number((wide.toolbar.top - wide.card.bottom).toFixed(2)) : "—"} px（mt-4 = ${TOOLBAR_GAP}） |
| 页头栅格 / hero grid | ${wide?.heroGrid?.gridTemplateColumns ?? "326px 326px 326px 326px"} + ${wide?.heroGrid?.columnGap ?? "16px"} |
| 第 3 张服务器卡右缘 / 3rd server-card right | ${wide?.serverCards?.[2]?.right ?? "—"} px |
| 卡片右缘 / card right | ${wide?.card?.right ?? "—"} px（= 第 3 张卡 + ${CARD_EXTEND_PX}px） |
| 卡片—地球重叠 / card–globe overlap | ${fade?.overlap ?? CARD_OVERLAP_PX} px（32–48） |
| 卡片右缘硬线扫描 / right-edge scan | 最大相邻差 ${fadeDark?.edge?.maxEdgeDelta ?? 0} / ${fadeLight?.edge?.maxEdgeDelta ?? 0}，最长连续 1px 线 ${fadeDark?.edge?.longestRun ?? 0} / ${fadeLight?.edge?.longestRun ?? 0} px |
| 渐隐区大洲标签最低对比度 / region-label contrast | 暗 ${labelReading(fadeDark)} / 亮 ${labelReading(fadeLight)} |
| 渐隐区流量最低对比度 / traffic contrast | 暗 ${trafficReading(fadeDark)} / 亮 ${trafficReading(fadeLight)} |
| 交界 ±40px 相邻列色差 / seam adjacent-column delta | 暗 ${fadeDark?.seam?.maxDelta ?? 0} / 亮 ${fadeLight?.seam?.maxDelta ?? 0}（≤2） |
| 顶部口径 / headline counts | ${wide?.headline?.text ?? "—"}（= 筛选 Tab：${(wide?.filterCounts ?? []).map((button) => button.text).join(" / ")}）；无胶囊 / 状态点 / 比例条 |
| 四图基线 / chart baseline | top ${wide?.sparklines?.[0]?.top ?? "—"} / bottom ${wide?.sparklines?.[0]?.bottom ?? "—"}（四图差 0px） |
| 最忙节点 badge / busiest badge | ${wide?.busiest?.text ?? "—"} |
| 国家节点 / country nodes | ${wide?.globeNodes ?? NODES.length} |
| 陆地点阵 / land samples | ${wide?.landSamples ?? 0} |
| 状态计数 / status counts | ${STATUS_COUNTS.online} online / ${STATUS_COUNTS.partial} degraded / ${STATUS_COUNTS.offline} offline |
| 聚合节点 / aggregated countries | ${wide?.globeAggregated ?? "—"} |
| 三态形状 / shapes | 白底灰边 online / 白底红边 abnormal / 红色实心 offline |
| 球体 / sphere | 径向渐变 35% 28% + 双向内阴影 + 0 24px 40px -24px 落影 + 左上高光；无 1px 均匀描边、无 mask |
| 球下落影 / ground shadow | blur 24px，opacity 0.1 light / 0.12 dark |
| 轴倾角 / axis tilt | 18°（tilt-before 图用 pitch −6° 等价旧版 12°） |
| 标记直径 / marker diameter | 14–18px（单点 14、聚合 16 / 18），数字 11px，贴面底圈 opacity 0.15 |
| JP（4 台）/ JP (4 nodes) | ${nodeReading("JP")} |
| KR（2 台）/ KR (2 nodes) | ${nodeReading("KR")} |
| HK（1 台）/ HK (1 node) | ${nodeReading("HK")} |
| 大洲堆叠条 / continent stack | ${wide?.segments?.length ?? 0} 段，条高 ${wide?.regionBar?.height ?? 4}px、宽 ${wide?.regionBar?.width ?? "—"}px；段色为 --primary 0.85→0.18 品牌色阶（无红 / 橙）；图例 tags ${wide?.labels?.length ?? 0} 个（中性色块 + 名称 + 在线/总数 + 可选「N 离线 / N 降级」，无状态圆点，不按段宽对齐） |
| 图例 / legend | 地区分布第一行行末 24px 圆形 \`?\`（无可见文案，不压地球），右缘与行对齐；悬停 tooltip ${report.metrics["1440/dark-hint-tooltip"]?.fontSize ?? "12px"} |
| 中心点透明度 / centre dot alpha | ${wide?.neutralAlpha ?? 0.7}（范围 0.25–0.7；球缘 ${wide?.edgeScale ?? 0.55}×，左上光源 ±${wide?.lightStrength ?? 0.16}；合成 ${wide?.colors?.neutralSurface?.join(", ") ?? "—"}，对比度 ${wide?.contrast?.neutral ?? "—"}:1） |
| 图例三态 / legend | 白底 = 在线 / 红边 = 异常 / 红点 = 离线（中英双语，390 同样 24px） |
| 可用率色阶 / availability tones | 98.96% 前景色 · 94% warning · 89% destructive（≥95 / 90–95 / <90） |
| 自转 / auto-spin | ${wide?.rotationSpeed ?? 0.08} rad/s（${wide?.rotationPeriod ?? 78.5}s / turn）；悬停暂停，松手 ${wide?.globeResumeMs ?? 3000}ms 后恢复 |
| 大洲聚焦 / continent focus | 600ms ease-out → ${report.metrics["1440/dark-focus-hover"]?.focusContinent ?? "—"}（${report.metrics["1440/dark-focus-hover"]?.focusLon ?? "—"}°, ${report.metrics["1440/dark-focus-hover"]?.focusLat ?? "—"}°），变暗 ${report.metrics["1440/dark-focus-hover"]?.focusDimAlpha ?? GLOBE_FOCUS_DIM_ALPHA} |
| 节点对比度 / node contrast | ${Math.min(
    wide?.contrast?.online ?? 0,
    wide?.contrast?.partial ?? 0,
    wide?.contrast?.offline ?? 0,
  ).toFixed(2)}:1 起 / min |
| 横向溢出 / horizontal overflow | ${wide?.scrollWidth ?? 0} ≤ ${wide?.viewport?.width ?? 1440} |

Screenshots: 1440 / 390 × light / dark, \`globe-closeup-*\` (sphere shading +
ground shadow), \`markers-*\` (aggregated / abnormal / offline markers),
\`tilt-18-after-*\` and \`tilt-12-before-*\`, the 3x
\`fade-seam-1440-{dark,light}.png\` close-ups of the card→globe seam, one globe
hover per status, \`availability-{9896,94,89}-*\`, the "?"
legend tooltip (zh + en), the continent stack above/below layout (1440 / 390,
light / dark), its segment and label country-detail hovers, its all-continent
overview and keyboard focus (1440 / 390, light / dark), the three verdicts at
1440 / 390 × light / dark (\`headline-{partial,normal,offline}-*\`), the
low-availability inline note fixture (\`headline-low-*\`, beside the uptime
percentage at 390), the static verdict label and its reduced-motion shot
(\`headline-static-*\` / \`headline-reduced-motion-*\`),
a 12-country fixture showing 8 rows + \`+4\` (\`region-overflow-1440-dark.png\`),
the English page and the reduced-motion still. The \`focus-before-*\` / \`focus-after-*\` pair shows the
globe angle before and after hovering the segment farthest from the current angle;
\`focus-keyboard-*\` is the same link driven by keyboard focus. The \`empty-*\` shots use an all-null series (one
"Collecting data" hint at the first chart's bottom-right); \`three-regions-*\` /
\`three-hero-*\` use a three-continent fixture (segments keep the 4 : 2 : 2 node
share at both 1440 and 390); \`all-offline-{viewport,page}-*\` show the all-offline
state at 1440 / 390 × light / dark, where the header is the only place the
update time appears (the old note under the hero is gone). \`report.json\` holds
every assertion and geometry / pixel reading.

Generated: ${report.generatedAt}
Checks: ${report.checks.length - failed.length}/${report.checks.length} passed
`,
);

if (failed.length > 0) {
  for (const item of failed) {
    console.error(`FAIL ${item.name}: ${item.detail}`);
  }
  process.exitCode = 1;
} else {
  console.log(`all ${report.checks.length} checks passed`);
}
