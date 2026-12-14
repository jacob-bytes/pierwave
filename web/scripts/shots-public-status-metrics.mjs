// 公开状态页「资源趋势」验收：管理端两个开关 + 详情页多范围资源趋势卡。
//
// 前置：`cd web && npm run build`（脚本自己复制 dist 快照并起静态服务器，
// 不需要主控 / 数据库 / 真实 Agent）。
// 用法：node web/scripts/shots-public-status-metrics.mjs
//   - `OUT_DIR=/tmp/xxx`：截图与 report.json 落到指定目录（不写仓库截图）；
//   - `--check`：未指定 OUT_DIR 时落到系统临时目录，供 `make check` 使用。
//
// 覆盖：
// - 设置卡：两个开关的关 / 开 / 依赖禁用（资源趋势关 → 连接/进程禁用；
//   公开状态页关 → 两个都禁用）与事实边界说明；
// - 一次 PATCH 提交两个新键（JSON 布尔 true），并回显保存后的值；
// - 后端错误 code（settings.bool_invalid）在前端按当前语言展示；
// - 详情页：五张纵向面板（CPU 与负载 / 内存 / 硬盘 / 网络速率 / 连接与进程），
//   每张独立 Card；双轴（CPU 左 %、负载右；连接左、进程右）、内存 / 硬盘
//   0–total 字节轴、网络对数轴（地板 1 KB/s）；
// - 头部读数：CPU 0.6% / 负载 0.03、419 MB / 960 MB、6.19 GB / 39.1 GB、
//   末点 ↓ 2.3 KB/s / ↑ 3.7 KB/s、TCP 34 / 进程 116；
// - 视觉：p-4、标题 12px muted、图高 1440=150 / 390=120、面板间距 12px、
//   左轴 68px / 右轴 36px、五张图 x 轴逐像素对齐；
// - 面积渐变 0.24 → 0、线 1.5px、无动画、只有 3 条水平虚线网格、y 轴 4 档、
//   x 轴 4 个时刻 + 现在；孤立点画 2px 圆，连续点才连线；
// - 覆盖率按各自序列判断：1 / 288 每张面板进入积累态；30 / 288 全是孤立点；
//   1 小时缺口让每条线断成两段；当前桶缺口时头部回退到最后有效采样并标时间；
// - 连接 / 进程开关关闭（数组缺失）时只渲染 4 张面板；
// - 空数组 / 全 null 面板空态、不画假线；metrics_24h 为 null 时整块不渲染；
// - 时间范围：单胶囊分段控件里的五个选项（1 小时 / 6 小时 / 1 天 / 7 天 /
//   30 天，英文 1h / 6h / 1d / 7d / 30d），默认 24h；整组共用一个圆角外框，
//   选项无逐项边框，选中只有浅主色底；1440 / 390 × 亮 / 暗 × 五个选中态
//   各有控件特写与完整卡片截图；切换只请求 `metrics?range=…`，点数分别为
//   60 / 72 / 288 / 168 / 120；24h 用详情 `metrics_24h`（零额外请求），切回
//   已加载范围命中缓存不再请求；失败可在卡片内重试；旧后端 404 时退回 24h、
//   其它选项禁用（opacity + title）并说明；
// - tooltip：CPU / 网络 / 连接三张面板各自独立，垂直虚线准线吸附最近桶、
//   实心圆、`MM/DD HH:mm` 时间、每序列色块 / 名称 / 读数、缺失值写 —；
//   浮层 portal 到 body，跟随指针并在视口边缘避让，不会被卡片裁切；
// - 390 触摸轻点同样出现 tooltip；
// - 1440 / 390、亮 / 暗、中英文无横向溢出，无控制台错误。
//
// 截图落在 `web/screenshots/public-status-metrics/`，断言报告在 report.json。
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
import en from "../src/i18n/en.ts";
import zh from "../src/i18n/zh-CN.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const BUILD_DIST = resolve(WEB, "dist");
const CHECK = process.argv.includes("--check");
const OUT = process.env.OUT_DIR
  ? resolve(process.env.OUT_DIR)
  : CHECK
    ? mkdtempSync(resolve(tmpdir(), "pierwave-public-status-metrics-"))
    : resolve(WEB, "screenshots/public-status-metrics");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

mkdirSync(OUT, { recursive: true });

async function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) {
    candidates.push(process.env.PLAYWRIGHT_MODULE);
  }
  const npxRoot = resolve(WEB, "..", ".npm-cache", "_npx");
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

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

// 用当前时刻做窗口末端：x 轴右端只有在数据确实到「现在」附近时才写
// 「现在」（见 metricAxisRightEdge）。写死过去的时间会让这条断言永远失败。
const STEP = 300;
// 对齐到桶边界：最后一个桶就是 NOW，右端才能判成「现在」。
const NOW = Math.floor(Date.now() / 1_000 / STEP) * STEP;
const COUNT = 288;
const START = NOW - (COUNT - 1) * STEP;
const TIMES = Array.from({ length: COUNT }, (_, index) => START + index * STEP);
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const CPU_GAPS = new Set([40, 41, 42, 43, 44, 120, 121, 200, 201, 202, 203]);
const LOAD_GAPS = new Set([40, 41, 120, 200, 201]);
const MEM_GAPS = new Set([55, 56, 57]);
const DISK_GAPS = new Set([80, 81, 82, 83, 84, 180]);
const NET_GAPS = new Set([60, 61, 62, 63, 64, 180]);
const CONN_GAPS = new Set([30, 31, 32, 90, 91, 220]);
const PROCESS_GAPS = new Set([30, 31, 32, 120, 220]);

/* 最后一个桶刻意对齐需求里的读数：CPU 0.6%、负载 0.03、内存 419/960 MB、
   硬盘 6.19/39.1 GB、下行 2.3 KB/s、上行 3.7 KB/s、TCP 34、进程 116。 */
function cpuValue(index) {
  if (CPU_GAPS.has(index)) return null;
  if (index === COUNT - 1) return 0.6;
  return Math.max(
    0,
    Math.round(
      (0.3 + 4.2 * Math.abs(Math.sin(index / 9)) + 1.4 * Math.cos(index / 5)) * 10,
    ) / 10,
  );
}

function loadValue(index) {
  if (LOAD_GAPS.has(index)) return null;
  if (index === COUNT - 1) return 0.03;
  return Math.max(
    0,
    Math.round((0.25 + 0.9 * Math.abs(Math.sin(index / 11))) * 100) / 100,
  );
}

function memUsed(index) {
  if (MEM_GAPS.has(index)) return null;
  if (index === COUNT - 1) return Math.round(419 * MIB);
  return Math.round((300 + 380 * (0.5 + 0.5 * Math.sin(index / 9))) * MIB);
}

function memTotal(index) {
  return index === 150 ? null : 960 * MIB;
}

function diskUsed(index) {
  if (DISK_GAPS.has(index)) return null;
  if (index === COUNT - 1) return Math.round(6.19 * GIB);
  return Math.round((5.2 + 2.8 * (0.5 + 0.5 * Math.sin(index / 13))) * GIB);
}

function diskTotal() {
  return Math.round(39.1 * GIB);
}

/** 对数速率：平滑跨 2 KB/s–512 KB/s，每 97 个桶来一次突发。 */
function rxValue(index) {
  if (NET_GAPS.has(index)) return null;
  if (index === COUNT - 1) return Math.round(2.3 * 1024);
  const boost = index % 97 === 0 ? 1.6 : 0;
  return Math.round(
    1024 * 2 ** (1.6 + 2.4 * Math.sin(index / 17) + 1.2 * Math.cos(index / 41) + boost),
  );
}

function txValue(index) {
  if (NET_GAPS.has(index)) return null;
  if (index === COUNT - 1) return Math.round(3.7 * 1024);
  return Math.round(
    1024 * 2 ** (0.4 + 2.1 * Math.sin(index / 23 + 1.1) + 0.8 * Math.cos(index / 53)),
  );
}

function connValue(index) {
  if (index === COUNT - 1) return 34;
  if (CONN_GAPS.has(index)) return null;
  return 30 + Math.round(24 * Math.abs(Math.sin(index / 6)));
}

function processValue(index) {
  if (index === COUNT - 1) return 116;
  if (PROCESS_GAPS.has(index)) return null;
  return 100 + Math.round(30 * Math.abs(Math.cos(index / 8)));
}

function arrayOf(fn) {
  return Array.from({ length: COUNT }, (_, index) => fn(index));
}

const DATA_METRICS = {
  step_secs: STEP,
  start: START,
  t: TIMES,
  cpu_percent: arrayOf(cpuValue),
  load1: arrayOf(loadValue),
  rx_bps: arrayOf(rxValue),
  tx_bps: arrayOf(txValue),
  mem_used: arrayOf(memUsed),
  mem_total: arrayOf(memTotal),
  disk_used: arrayOf(diskUsed),
  disk_total: arrayOf(diskTotal),
  conn_count: arrayOf(connValue),
  process_count: arrayOf(processValue),
};

/** 内存全空、没有连接 / 进程：内存面板空态，第五张面板不出现。 */
const PARTIAL_METRICS = {
  step_secs: STEP,
  start: START,
  t: TIMES,
  cpu_percent: arrayOf(cpuValue),
  load1: arrayOf(loadValue),
  rx_bps: arrayOf(rxValue),
  tx_bps: arrayOf(txValue),
  mem_used: TIMES.map(() => null),
  mem_total: TIMES.map(() => null),
  disk_used: arrayOf(diskUsed),
  disk_total: arrayOf(diskTotal),
};

const EMPTY_METRICS = {
  step_secs: STEP,
  start: START,
  t: TIMES,
  cpu_percent: [],
  load1: [],
  rx_bps: [],
  tx_bps: [],
  mem_used: [],
  mem_total: [],
  disk_used: [],
  disk_total: [],
};

/** 连接全 null、进程有数据：连接线不画，但进程线仍在同一张双轴面板里。 */
const PROCESS_ONLY_METRICS = {
  ...DATA_METRICS,
  conn_count: TIMES.map(() => null),
  process_count: arrayOf((index) => 100 + (index % 9)),
};

/** 连接 / 进程只有个位数：计数轴仍必须是整数刻度。 */
const LOW_COUNT_METRICS = {
  ...DATA_METRICS,
  conn_count: TIMES.map((_, index) => (index % 3) + 1),
  process_count: TIMES.map((_, index) => (index % 2) + 1),
};

/** 公开开关关闭：后端整个键缺失，公开页不渲染第五张空面板。 */
const NO_CONN_METRICS = (({ conn_count, process_count, ...rest }) => rest)(
  DATA_METRICS,
);

/**
 * 覆盖率感知场景：同一个 288 桶窗口，只有 `validIndices` 里的桶有读数。
 *
 * CPU / 负载 / 内存 / 硬盘 / 网络 / 连接 / 进程都按同一组下标取数，
 * 每张面板的覆盖档一致，便于验收布局。
 */
function coverageFixture(validIndices) {
  const valid = new Set(validIndices);
  const maybe = (index, make) => (valid.has(index) ? make(index) : null);
  return {
    step_secs: STEP,
    start: START,
    t: TIMES,
    cpu_percent: TIMES.map((_, index) => maybe(index, (i) => 22 + (i % 7))),
    load1: TIMES.map((_, index) => maybe(index, (i) => 0.3 + (i % 5) * 0.1)),
    rx_bps: TIMES.map((_, index) => maybe(index, (i) => 2_000 + (i % 7) * 900)),
    tx_bps: TIMES.map((_, index) => maybe(index, (i) => 900 + (i % 5) * 300)),
    mem_used: TIMES.map((_, index) => maybe(index, () => Math.round(419 * MIB))),
    mem_total: TIMES.map(() => 960 * MIB),
    disk_used: TIMES.map((_, index) => maybe(index, () => Math.round(6.19 * GIB))),
    disk_total: TIMES.map(() => Math.round(39.1 * GIB)),
    conn_count: TIMES.map((_, index) => maybe(index, (i) => 30 + (i % 11))),
    process_count: TIMES.map((_, index) => maybe(index, (i) => 100 + (i % 13))),
  };
}

/** 1 / 288：只采到最老的一个桶，当前桶仍是缺口。 */
const ACCUMULATING_METRICS = coverageFixture([0]);

/** 30 / 288：均匀分布、彼此至少隔 9 个桶 → 全是孤立点，不能连线。 */
const SPARSE_30_METRICS = coverageFixture(
  Array.from({ length: 30 }, (_, index) => Math.round((index * 287) / 29)),
);

/** 200 / 288：两段各 100 点、中间 88 个空桶 → 两段线 + 中间缺口。 */
const SPARSE_200_METRICS = coverageFixture([
  ...Array.from({ length: 100 }, (_, index) => index),
  ...Array.from({ length: 100 }, (_, index) => 188 + index),
]);

/** 288 / 288：完整曲线（仍有离散缺口，用来验收断线）。 */
const FULL_288_METRICS = coverageFixture(
  Array.from({ length: COUNT }, (_, index) => index),
);

/** 287 / 288：历史几乎完整，但最后一个桶空缺 → 头部读最后有效采样。 */
const CURRENT_EMPTY_METRICS = coverageFixture(
  Array.from({ length: COUNT - 1 }, (_, index) => index),
);

/** 连续 12 个桶（1 小时）完全没有采样：每张面板都应断成两段。 */
const HOUR_GAP_METRICS = coverageFixture(
  Array.from({ length: COUNT }, (_, index) => index).filter(
    (index) => index < 96 || index >= 108,
  ),
);


/* ------------------------------------------------------------------ */
/* 时间范围：1h / 6h / 24h / 7d / 30d                                  */
/* ------------------------------------------------------------------ */

/*
 * 后端契约（独立抄一份，不 import 被测代码）：
 * 1h→60 点/60s，6h→72 点/300s，24h→288 点/300s，7d→168 点/3600s，
 * 30d→120 点/21600s。range 回显、step_secs、t 与各数组都必须等长。
 */
const RANGE_META = {
  "1h": { step: 60, count: 60 },
  "6h": { step: 300, count: 72 },
  "24h": { step: 300, count: 288 },
  "7d": { step: 3_600, count: 168 },
  "30d": { step: 21_600, count: 120 },
};

const RANGE_ORDER = ["1h", "6h", "24h", "7d", "30d"];

function rangeFixture(range) {
  const meta = RANGE_META[range];
  if (!meta) throw new Error(`unknown range ${range}`);
  const start = NOW - (meta.count - 1) * meta.step;
  const times = Array.from(
    { length: meta.count },
    (_, index) => start + index * meta.step,
  );
  const wave = (base, spread, period, phase = 0) =>
    times.map(
      (_, index) =>
        Math.round(
          (base + spread * (0.5 + 0.5 * Math.sin(index / period + phase))) * 10,
        ) / 10,
    );
  return {
    range,
    step_secs: meta.step,
    start,
    t: times,
    cpu_percent: wave(18, 42, 7),
    load1: wave(0.2, 1.4, 9, 0.7),
    mem_used: wave(280 * MIB, 420 * MIB, 11),
    mem_total: times.map(() => 960 * MIB),
    disk_used: wave(5 * GIB, 1.4 * GIB, 13),
    disk_total: times.map(() => Math.round(39.1 * GIB)),
    rx_bps: wave(2_000, 80_000, 17),
    tx_bps: wave(900, 26_000, 19, 0.4),
    conn_count: wave(30, 24, 6),
    process_count: wave(100, 30, 8, 1.1),
  };
}

const SCENARIOS = {
  data: DATA_METRICS,
  partial: PARTIAL_METRICS,
  empty: EMPTY_METRICS,
  processOnly: PROCESS_ONLY_METRICS,
  lowCount: LOW_COUNT_METRICS,
  noConn: NO_CONN_METRICS,
  accumulating: ACCUMULATING_METRICS,
  sparse30: SPARSE_30_METRICS,
  sparse200: SPARSE_200_METRICS,
  full: FULL_288_METRICS,
  currentEmpty: CURRENT_EMPTY_METRICS,
  hourGap: HOUR_GAP_METRICS,
  none: null,
};

function buildServer() {
  return {
    id: "srv-metrics",
    name: "东京-01",
    online: true,
    xray_running: true,
    load1: 0.42,
    cpu_percent: 23,
    mem_used: 3_200_000_000,
    mem_total: 8_000_000_000,
    disk_used: 41_000_000_000,
    disk_total: 120_000_000_000,
    uptime_secs: 864_000,
    last_seen: NOW - 12,
    net_rx_bps: 320_000,
    net_tx_bps: 96_000,
    net_rx_bytes: 8_400_000_000,
    net_tx_bytes: 2_100_000_000,
    latency_ms: 34,
    country_code: "JP",
    os_name: "Debian GNU/Linux",
    os_version: "13",
    virt: "kvm",
    arch: "x86_64",
    uptime_24h: 23 / 24,
    uptime_7d: 0.994,
    buckets_24h: Array.from({ length: 24 }, (_, hour) => ({
      ts: NOW - (23 - hour) * 3_600,
      online_ratio: hour === 7 ? 0 : 0.99,
    })),
    outage_minutes_24h: 7,
    first_seen_at: NOW - 90 * 86_400,
    inbound_count: 3,
    // 费用与流量卡的两栏布局（58/42 + 分隔线）需要在 916px 的右栏里验收，
    // 因此这里给出一套完整的计费字段；值不改动卡片自身的任何文案逻辑。
    paid_until: "2027-01-15",
    price_cents: 26800,
    currency: "CNY",
    billing_cycle: "monthly",
    billing_cycle_unit: "month",
    billing_cycle_count: 1,
    group_name: "测试分组",
    buckets_7d_6h: [],
    buckets_7d: [],
  };
}

function publicStatusBody(server) {
  return {
    panel_name: "PierWave Status",
    generated_at: NOW,
    billing_hidden: true,
    summary: {
      servers_total: 1,
      servers_online: 1,
      nodes_total: 3,
      traffic_today: 154 * GIB,
      traffic_month: 714 * GIB,
    },
    servers: [server],
    series: null,
  };
}

function baseSettings(overrides = {}) {
  return {
    panel_name: "PierWave",
    login_max_attempts: 5,
    login_lock_secs: 600,
    session_ttl_hours: 72,
    agent_upgrade_concurrency: 1,
    public_status_enabled: 1,
    public_billing_visible: 1,
    public_server_metrics: false,
    public_server_conn_process: false,
    agent_base_url: "",
    subscription_base_url: "",
    update_check_enabled: true,
    update_check_interval_hours: 6,
    contact_telegram: "",
    contact_email: "",
    contact_url: "",
    contact_note: "",
    announcement: "",
    announcement_level: "info",
    announcement_updated_at: 0,
    master_country_override: "",
    master_country_detected: "JP",
    master_geo_auto: true,
    master_geo_url: "",
    public_master_location: false,
    ...overrides,
  };
}

/** 与 `formatClockTime` 相同的 UTC+8 时钟标签（独立计算，不 import 被测代码）。 */
function utc8Clock(ts) {
  const date = new Date((ts + 8 * 3_600) * 1_000);
  return `${String(date.getUTCHours()).padStart(2, "0")}:${String(
    date.getUTCMinutes(),
  ).padStart(2, "0")}`;
}

/* ------------------------------------------------------------------ */
/* 静态服务器 / API mock                                               */
/* ------------------------------------------------------------------ */

async function snapshotDist() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const directory = mkdtempSync(resolve(tmpdir(), "pierwave-metrics-"));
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

const DIST = await snapshotDist();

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

const { port } = await startStaticServer();
const BASE = `http://127.0.0.1:${port}`;
const SERVER = buildServer();

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function settingsState(settings, patchError) {
  return { settings: structuredClone(settings), patchError, lastPatch: null };
}

async function handleSettingsApi(route, state) {
  const request = route.request();
  const url = new URL(request.url());
  if (url.pathname === "/api/v1/auth/me") {
    return json(route, {
      user: { id: "u-admin", username: "admin", role: "admin" },
    });
  }
  if (url.pathname === "/api/v1/health") {
    return json(route, { status: "ok", version: "0.19.6", panel_name: "PierWave" });
  }
  if (url.pathname === "/api/v1/settings") {
    if (request.method() === "PATCH") {
      if (state.patchError) {
        return json(
          route,
          {
            code: state.patchError,
            error: "模拟后端字段校验失败",
            params: { label: "公开服务器资源趋势开关" },
          },
          400,
        );
      }
      const patch = request.postDataJSON() ?? {};
      Object.assign(state.settings, patch);
      state.lastPatch = patch;
      return json(route, { items: state.settings, secret_errors: null });
    }
    return json(route, { items: state.settings, secret_errors: null });
  }
  if (url.pathname === "/api/v1/public-status/servers") {
    return json(route, { items: [] });
  }
  if (url.pathname === "/api/v1/updates") {
    return json(route, {
      master: {
        current: "0.19.6",
        latest: null,
        update_available: false,
        release_url: null,
        released_at: null,
        checked_at: NOW,
        error: null,
      },
      agents: { current_protocol: 1, min_supported: 1, versions: [] },
    });
  }
  return json(route, { items: [] });
}

async function handleStatusApi(route, metrics, options = {}) {
  const url = new URL(route.request().url());
  // 详情页页头用公开 /health 取面板名（不再拉整份状态列表）。
  if (url.pathname === "/api/v1/health") {
    return json(route, { status: "ok", version: "0.19.6", panel_name: "PierWave Status" });
  }
  if (url.pathname === "/api/v1/public/status") {
    return json(route, publicStatusBody(SERVER));
  }
  const metricsMatch = url.pathname.match(
    /^\/api\/v1\/public\/status\/([^/]+)\/metrics$/,
  );
  if (metricsMatch) {
    const range = url.searchParams.get("range") ?? "24h";
    options.rangeRequests?.push(range);
    // 旧后端没有该端点：只影响 metrics，详情接口照常返回 metrics_24h。
    if (options.legacyMetrics) {
      return json(route, { error: "not found", code: "not_found" }, 404);
    }
    if (options.failRanges?.has(range)) {
      return json(
        route,
        { error: "模拟趋势加载失败", code: "public_status.metrics_failed" },
        500,
      );
    }
    return json(route, rangeFixture(range));
  }
  if (url.pathname === `/api/v1/public/status/${SERVER.id}`) {
    return json(route, {
      server: SERVER,
      series_24h: {
        window_secs: 86_400,
        step_secs: 3_600,
        t: Array.from({ length: 24 }, (_, index) => NOW - (23 - index) * 3_600),
        latency_ms: Array.from({ length: 24 }, (_, index) =>
          index % 7 === 3 ? null : 30 + (index % 9),
        ),
      },
      metrics_24h: metrics,
    });
  }
  return json(route, { error: "not found", code: "not_found" }, 404);
}

/* ------------------------------------------------------------------ */
/* 浏览器与报告                                                        */
/* ------------------------------------------------------------------ */

const browser = await chromium.launch({
  executablePath: CHROME,
  args: ["--hide-scrollbars"],
});

const report = {
  base: BASE,
  generatedAt: new Date().toISOString(),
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

async function shot(page, name) {
  const file = `${name}.png`;
  // 整页截图前回到顶部：sticky 页头不会在长图中间再出现一次（390 尤其明显），
  // 也保证「费用卡首屏可见」这类验收图与真实首屏一致；截图后恢复原滚动位置，
  // 避免下一次 click / 测量因为滚动位置变化而误报「切 tab 重排」。
  const scrollY = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(80);
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    fullPage: true,
  });
  await page.evaluate((y) => window.scrollTo(0, y), scrollY);
  report.shots.push({ name, file, fullPage: true });
}

async function shotElement(locator, name) {
  const file = `${name}.png`;
  await locator.screenshot({ path: resolve(OUT, file), animations: "disabled" });
  report.shots.push({ name, file, fullPage: false });
}


/**
 * 长区块截图：先回到页首，再按整页坐标裁出区块。
 * 直接对 locator 截图时，390 的 sticky 页头会压在资源趋势上；整页 + clip
 * 既避开页头，也保证五张面板无论多高都完整入镜。
 */
async function shotSection(locator, name) {
  const file = `${name}.png`;
  const page = locator.page();
  const scrollY = await page.evaluate(() => window.scrollY);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(80);
  const box = await locator.boundingBox();
  if (!box) throw new Error(`${name}: 区块没有布局尺寸`);
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    fullPage: true,
    clip: {
      x: Math.max(0, box.x),
      y: Math.max(0, box.y),
      width: Math.min(box.width, 100000),
      height: Math.min(box.height, 100000),
    },
  });
  await page.evaluate((y) => window.scrollTo(0, y), scrollY);
  report.shots.push({ name, file, fullPage: false });
}

async function openPage({
  path,
  width,
  height,
  theme,
  routeHandler,
  locale = "zh-CN",
  hasTouch = false,
}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    hasTouch,
    isMobile: hasTouch,
  });
  const page = await context.newPage();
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
  await page.route("**/api/v1/**", routeHandler);
  await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => document.fonts.ready);
  return { context, page, consoleErrors };
}

function overflowOk(layout, width) {
  return (
    layout.scrollWidth === layout.clientWidth &&
    layout.clientWidth === width &&
    layout.bodyScrollWidth <= width + 1
  );
}

/* ------------------------------------------------------------------ */
/* 设置卡：关 / 开 / 依赖禁用 / 提交 / 错误 code                         */
/* ------------------------------------------------------------------ */

function settingsRun(options) {
  const state = settingsState(options.settings, options.patchError ?? null);
  return { state, handler: (route) => handleSettingsApi(route, state) };
}

async function settingsCard(page) {
  const title = page.getByText(zh.settings.publicStatus.title, { exact: true });
  await title.waitFor({ state: "visible", timeout: 30_000 });
  const card = title.locator("xpath=ancestor::*[@data-slot='card'][1]");
  await card.scrollIntoViewIfNeeded();
  return card;
}

async function measureSettings(page) {
  return page.evaluate(
    ({ metricsLabel, connLabel, metricsNote, connFact, connDisabled }) => {
      const read = (id) => {
        const element = document.getElementById(id);
        if (!element) return { present: false };
        return {
          present: true,
          checked: element.getAttribute("aria-checked"),
          disabled:
            element.hasAttribute("disabled") ||
            element.getAttribute("aria-disabled") === "true",
        };
      };
      const metricsSwitch = document.getElementById(
        "settings-public-server-metrics",
      );
      const card = metricsSwitch?.closest('[data-slot="card"]') ?? null;
      const text = card?.textContent ?? "";
      return {
        metrics: read("settings-public-server-metrics"),
        conn: read("settings-public-server-conn-process"),
        cardText: text,
        hasMetricsLabel: text.includes(metricsLabel),
        hasConnLabel: text.includes(connLabel),
        hasFact: text.includes(connFact),
        hasDisabledNote: text.includes(connDisabled),
        overflow: {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          bodyScrollWidth: document.body.scrollWidth,
        },
      };
    },
    {
      metricsLabel: zh.settings.publicStatus.serverMetrics,
      connLabel: zh.settings.publicStatus.connProcess,
      metricsNote: zh.settings.publicStatus.serverMetricsNote,
      connFact: zh.settings.publicStatus.connProcessNote,
      connDisabled: zh.settings.publicStatus.connProcessDisabled,
    },
  );
}

const SETTINGS_RUNS = [
  {
    name: "settings-off",
    width: 1440,
    height: 1000,
    theme: "light",
    settings: baseSettings(),
    expect: { metrics: false, conn: false, metricsDisabled: false, connDisabled: true },
  },
  {
    name: "settings-on",
    width: 1440,
    height: 1000,
    theme: "dark",
    settings: baseSettings({
      public_server_metrics: true,
      public_server_conn_process: true,
    }),
    expect: { metrics: true, conn: true, metricsDisabled: false, connDisabled: false },
  },
  {
    name: "settings-status-off",
    width: 1440,
    height: 1000,
    theme: "light",
    settings: baseSettings({
      public_status_enabled: 0,
      public_server_metrics: true,
      public_server_conn_process: true,
    }),
    expect: { metrics: true, conn: true, metricsDisabled: true, connDisabled: true },
  },
  {
    name: "settings-off-390",
    width: 390,
    height: 844,
    theme: "dark",
    settings: baseSettings(),
    expect: { metrics: false, conn: false, metricsDisabled: false, connDisabled: true },
  },
  {
    name: "settings-on-390",
    width: 390,
    height: 844,
    theme: "light",
    settings: baseSettings({
      public_server_metrics: true,
      public_server_conn_process: true,
    }),
    expect: { metrics: true, conn: true, metricsDisabled: false, connDisabled: false },
  },
];

for (const run of SETTINGS_RUNS) {
  const { state, handler } = settingsRun(run);
  const { context, page, consoleErrors } = await openPage({
    path: "/settings",
    width: run.width,
    height: run.height,
    theme: run.theme,
    routeHandler: handler,
  });
  try {
    const card = await settingsCard(page);
    await page.waitForSelector("#settings-public-server-metrics", { timeout: 30_000 });
    const data = await measureSettings(page);

    check(`${run.name}: 两个开关都渲染`, data.metrics.present && data.conn.present, JSON.stringify(data));
    check(
      `${run.name}: 开关读数`,
      data.metrics.checked === String(run.expect.metrics) &&
        data.conn.checked === String(run.expect.conn),
      JSON.stringify({ metrics: data.metrics, conn: data.conn }),
    );
    check(
      `${run.name}: 依赖禁用状态`,
      data.metrics.disabled === run.expect.metricsDisabled &&
        data.conn.disabled === run.expect.connDisabled,
      JSON.stringify({ metrics: data.metrics, conn: data.conn }),
    );
    check(
      `${run.name}: 标题与事实边界说明`,
      data.hasMetricsLabel && data.hasConnLabel && data.hasFact,
      JSON.stringify({ metrics: data.hasMetricsLabel, conn: data.hasConnLabel, fact: data.hasFact }),
    );
    if (!run.settings.public_status_enabled) {
      check(
        `${run.name}: 公开页关闭时说明连接/进程不会公开`,
        data.hasDisabledNote,
        data.cardText,
      );
    }
    check(
      `${run.name}: 无横向溢出`,
      overflowOk(data.overflow, run.width),
      JSON.stringify(data.overflow),
    );
    check(
      `${run.name}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    check(
      `${run.name}: 设置状态与 mock 一致`,
      state.settings.public_server_metrics === run.settings.public_server_metrics &&
        state.settings.public_server_conn_process === run.settings.public_server_conn_process,
      JSON.stringify(state.settings),
    );
    await shotElement(card, run.name);
    await shot(page, `${run.name}-page`);
  } finally {
    await context.close();
  }
}

/* 交互：资源趋势关 → 连接/进程禁用；打开后启用；一次保存提交两个 true。 */
{
  const { state, handler } = settingsRun({ settings: baseSettings() });
  const { context, page, consoleErrors } = await openPage({
    path: "/settings",
    width: 1440,
    height: 1000,
    theme: "light",
    routeHandler: handler,
  });
  try {
    await settingsCard(page);
    await page.waitForSelector("#settings-public-server-metrics", { timeout: 30_000 });

    const before = await measureSettings(page);
    check(
      "toggle: 初始资源趋势关、连接/进程禁用",
      before.metrics.checked === "false" &&
        before.metrics.disabled === false &&
        before.conn.disabled === true,
      JSON.stringify({ metrics: before.metrics, conn: before.conn }),
    );

    await page.click("#settings-public-server-metrics");
    await page.waitForFunction(
      () =>
        document
          .getElementById("settings-public-server-conn-process")
          ?.hasAttribute("disabled") === false,
      { timeout: 10_000 },
    );
    const afterMetrics = await measureSettings(page);
    check(
      "toggle: 打开资源趋势后连接/进程解除禁用",
      afterMetrics.metrics.checked === "true" && afterMetrics.conn.disabled === false,
      JSON.stringify({ metrics: afterMetrics.metrics, conn: afterMetrics.conn }),
    );

    await page.click("#settings-public-server-conn-process");
    const afterConn = await measureSettings(page);
    check(
      "toggle: 打开连接/进程后两开关都为开",
      afterConn.metrics.checked === "true" && afterConn.conn.checked === "true",
      JSON.stringify({ metrics: afterConn.metrics, conn: afterConn.conn }),
    );

    const patch = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/settings" &&
        response.request().method() === "PATCH",
    );
    await page.locator('button[type="submit"][form="settings-general-form"]').click();
    await patch;
    await page.waitForTimeout(240);

    check(
      "submit: PATCH 同时提交两个 JSON 布尔 true",
      state.lastPatch?.public_server_metrics === true &&
        state.lastPatch?.public_server_conn_process === true,
      JSON.stringify(state.lastPatch),
    );
    check(
      "submit: 保存回显仍是两个开",
      state.settings.public_server_metrics === true &&
        state.settings.public_server_conn_process === true,
      JSON.stringify(state.settings),
    );
    const saved = await measureSettings(page);
    check(
      "submit: 保存后开关保持开启且可编辑",
      saved.metrics.checked === "true" &&
        saved.conn.checked === "true" &&
        saved.conn.disabled === false,
      JSON.stringify({ metrics: saved.metrics, conn: saved.conn }),
    );
    check(
      "submit: 无控制台 / 页面异常",
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shot(page, "settings-saved-page");
  } finally {
    await context.close();
  }
}

/* 错误 code：settings.bool_invalid 按当前语言展示，而不是只报「保存失败」。 */
{
  const { handler } = settingsRun({
    settings: baseSettings(),
    patchError: "settings.bool_invalid",
  });
  const { context, page } = await openPage({
    path: "/settings",
    width: 1440,
    height: 1000,
    theme: "light",
    routeHandler: handler,
  });
  try {
    await settingsCard(page);
    await page.waitForSelector("#settings-public-server-metrics", { timeout: 30_000 });
    await page.click("#settings-public-server-metrics");
    const patch = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/settings" &&
        response.request().method() === "PATCH",
    );
    await page.locator('button[type="submit"][form="settings-general-form"]').click();
    await patch;
    const alert = page.locator('[data-slot="alert-description"]').first();
    await alert.waitFor({ state: "visible", timeout: 10_000 });
    const text = (await alert.textContent())?.trim() ?? "";
    const expected = zh.errors["settings.bool_invalid"].replace(
      "{label}",
      "公开服务器资源趋势开关",
    );
    check(
      "error code: settings.bool_invalid 按 code 展示中文文案",
      text === expected,
      `text=${text} expected=${expected}`,
    );
    await shot(page, "settings-error-code");
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 详情页：五张纵向资源面板                                            */
/* ------------------------------------------------------------------ */

async function openDetail({
  scenario,
  width,
  height,
  theme,
  locale = "zh-CN",
  legacyMetrics = false,
  failRanges = new Set(),
  hasTouch = false,
}) {
  const metrics = SCENARIOS[scenario];
  const rangeRequests = [];
  const { context, page, consoleErrors } = await openPage({
    path: `/status/${SERVER.id}`,
    width,
    height,
    theme,
    locale,
    hasTouch,
    routeHandler: (route) =>
      handleStatusApi(route, metrics, {
        rangeRequests,
        legacyMetrics,
        failRanges,
      }),
  });
  await page.waitForSelector('[data-slot="detail-overview"]', { timeout: 30_000 });
  if (metrics !== null) {
    await page.waitForSelector('[data-slot="detail-resource-trend"]', {
      timeout: 30_000,
    });
  } else {
    await page.waitForTimeout(300);
  }
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  return { context, page, consoleErrors, rangeRequests };
}

/** 视口截图（fixed tooltip 只有视口截图能带到；fullPage 会把 fixed 元素画错位）。 */
async function shotViewport(page, name) {
  const file = `${name}.png`;
  await page.screenshot({
    path: resolve(OUT, file),
    animations: "disabled",
    fullPage: false,
  });
  report.shots.push({ name, file, fullPage: false });
}

/** 与 `formatMonthDayClock` 相同的 UTC+8 `MM/DD HH:mm`（独立计算）。 */
function formatStamp(ts) {
  const date = new Date((ts + 8 * 3_600) * 1_000);
  return `${String(date.getUTCMonth() + 1).padStart(2, "0")}/${String(
    date.getUTCDate(),
  ).padStart(2, "0")} ${String(date.getUTCHours()).padStart(2, "0")}:${String(
    date.getUTCMinutes(),
  ).padStart(2, "0")}`;
}

const RANGE_LABELS = {
  "1h": zh.publicStatus.detail.resourceRange1h,
  "6h": zh.publicStatus.detail.resourceRange6h,
  "24h": zh.publicStatus.detail.resourceRange,
  "7d": zh.publicStatus.detail.resourceRange7d,
  "30d": zh.publicStatus.detail.resourceRange30d,
};

function rangeCount(range) {
  return RANGE_META[range].count;
}

async function waitForResourceRange(page, range) {
  await page.waitForFunction(
    (expected) =>
      document
        .querySelector('[data-slot="detail-resource-trend"]')
        ?.getAttribute("data-range") === expected,
    range,
    { timeout: 15_000 },
  );
  await page.waitForFunction(
    () => document.querySelector('[data-slot="resource-loading"]') === null,
    undefined,
    { timeout: 15_000 },
  );
}

async function selectRange(page, range) {
  const chip = page.locator(
    `[data-slot="resource-ranges"] [data-range="${range}"]`,
  );
  await chip.click();
  await waitForResourceRange(page, range);
}

async function measureTooltip(page, panel) {
  return page.evaluate((panelKey) => {
    const tooltip = document.querySelector('[data-slot="resource-tooltip"]');
    if (!tooltip) return null;
    const box = tooltip.getBoundingClientRect();
    const num = (value) => Number(value.toFixed(2));
    const plot = document.querySelector(
      `[data-slot="resource-plot"][data-panel="${panelKey}"]`,
    );
    const crosshair = plot?.querySelector('[data-slot="resource-crosshair"]');
    const crosshairBox = crosshair?.getBoundingClientRect() ?? null;
    const plotBox = plot?.getBoundingClientRect() ?? null;
    return {
      count: document.querySelectorAll('[data-slot="resource-tooltip"]').length,
      panel: tooltip.getAttribute("data-panel"),
      index: Number(tooltip.getAttribute("data-index")),
      time: Number(tooltip.getAttribute("data-time")),
      heading:
        tooltip.querySelector("p")?.textContent?.trim() ?? null,
      text: tooltip.textContent?.trim() ?? "",
      rows: [
        ...tooltip.querySelectorAll('[data-slot="resource-tooltip-row"]'),
      ].map((row) => ({
        series: row.getAttribute("data-series"),
        value: row.getAttribute("data-value"),
        missing: row.getAttribute("data-missing") === "true",
        text: row.textContent?.trim() ?? "",
      })),
      rect: {
        left: num(box.left),
        top: num(box.top),
        right: num(box.right),
        bottom: num(box.bottom),
        width: num(box.width),
        height: num(box.height),
      },
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },
      position: tooltip.parentElement
        ? getComputedStyle(tooltip.parentElement).position
        : null,
      side: tooltip.parentElement?.getAttribute("data-side") ?? null,
      insideCard:
        tooltip.closest('[data-slot="detail-resource-trend"]') !== null,
      crosshair: crosshair
        ? {
            index: Number(crosshair.getAttribute("data-index")),
            x: Number(crosshair.getAttribute("data-x")),
            borderStyle: getComputedStyle(crosshair).borderLeftStyle,
            left: num(crosshairBox.left),
            width: num(crosshairBox.width),
            height: num(crosshairBox.height),
            plotWidth: num(plotBox.width),
            plotHeight: num(plotBox.height),
            plotLeft: num(plotBox.left),
          }
        : null,
      dots: [
        ...(plot?.querySelectorAll('[data-slot="resource-cursor-dot"]') ?? []),
      ].map((dot) => ({
        series: dot.getAttribute("data-series"),
        index: Number(dot.getAttribute("data-index")),
        value: Number(dot.getAttribute("data-value")),
      })),
    };
  }, panel);
}

async function hoverPlot(page, panel, index, count) {
  const plot = page.locator(
    `[data-slot="resource-plot"][data-panel="${panel}"]`,
  );
  await plot.scrollIntoViewIfNeeded();
  const box = await plot.boundingBox();
  if (!box) throw new Error(`${panel}: 绘图区没有布局尺寸`);
  const x = box.x + (box.width * index) / Math.max(1, count - 1);
  const y = box.y + box.height * 0.45;
  await page.mouse.move(x, y);
  await page.waitForFunction(
    () => document.querySelector('[data-slot="resource-tooltip"]') !== null,
    undefined,
    { timeout: 10_000 },
  );
  await page.waitForTimeout(80);
  return { box, x, y };
}

function assertTooltipInsideViewport(label, tooltip) {
  const margin = 8;
  check(
    `${label}: tooltip 在视口内（不会被卡片裁切）`,
    tooltip !== null &&
      tooltip.position === "fixed" &&
      tooltip.insideCard === false &&
      tooltip.rect.left >= margin - 0.5 &&
      tooltip.rect.top >= margin - 0.5 &&
      tooltip.rect.right <= tooltip.viewport.width - margin + 0.5 &&
      tooltip.rect.bottom <= tooltip.viewport.height - margin + 0.5,
    JSON.stringify(tooltip),
  );
}

async function measureDetail(page) {
  return page.evaluate(() => {
    const num = (value) => Number(Number(value).toFixed(2));
    const rect = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: num(box.left),
        right: num(box.right),
        top: num(box.top),
        bottom: num(box.bottom),
        width: num(box.width),
        height: num(box.height),
      };
    };
    const alphaOf = (color) => {
      const slash = color.match(/\/\s*([0-9.e+-]+)\s*\)$/);
      if (slash) return Number(slash[1]);
      const rgba = color.match(/^rgba\([^)]*,\s*([0-9.]+)\)$/);
      if (rgba) return Number(rgba[1]);
      return color === "transparent" ? 0 : 1;
    };
    const card = document.querySelector('[data-slot="detail-resource-trend"]');
    const panels = [
      ...(card?.querySelectorAll('[data-slot="resource-panel"]') ?? []),
    ].map((panel) => {
      const plot = panel.querySelector('[data-slot="resource-plot"]');
      const readAxis = (side) => {
        const axis = panel.querySelector(
          `[data-slot="resource-yaxis"][data-axis="${side}"]`,
        );
        if (!axis) return null;
        return {
          width: num(axis.getBoundingClientRect().width),
          kind: axis.getAttribute("data-axis-kind"),
          log: axis.getAttribute("data-log") === "true",
          bottom: axis.getAttribute("data-bottom"),
          ticks: [...axis.querySelectorAll("[data-tick]")].map((tick) => ({
            value: Number(tick.getAttribute("data-tick")),
            label: tick.getAttribute("data-tick-label"),
          })),
        };
      };
      const legend = [
        ...panel.querySelectorAll('[data-slot="resource-legend-item"]'),
      ].map((item) => ({
        series: item.getAttribute("data-series"),
        reading: item.getAttribute("data-reading"),
        lastValue: item.getAttribute("data-last-value"),
        lastTime: item.getAttribute("data-last-time"),
        title: item.getAttribute("title"),
      }));
      const lines = [
        ...(plot?.querySelectorAll('[data-slot="resource-line"]') ?? []),
      ].map((line) => {
        const d = line.getAttribute("d") ?? "";
        return {
          series: line.getAttribute("data-series"),
          axis: line.getAttribute("data-axis"),
          points: Number(line.getAttribute("data-points")),
          segments: Number(line.getAttribute("data-segments")),
          strokeWidth: line.getAttribute("stroke-width"),
          moves: (d.match(/M/g) ?? []).length,
        };
      });
      const grid = [
        ...(plot?.querySelectorAll('[data-slot="resource-grid"]') ?? []),
      ].map((element) => ({
        orientation: element.getAttribute("data-orientation"),
        borderTopStyle: getComputedStyle(element).borderTopStyle,
      }));
      const gradients = plot
        ? [...plot.querySelectorAll("linearGradient")].map((gradient) =>
            [...gradient.querySelectorAll("stop")].map((stop) =>
              stop.getAttribute("stop-opacity"),
            ),
          )
        : [];
      const gradientColors = plot
        ? [...plot.querySelectorAll("linearGradient stop")].map((stop) =>
            stop.getAttribute("stop-color"),
          )
        : [];
      const isolated = [
        ...(plot?.querySelectorAll('[data-slot="resource-isolated"]') ?? []),
      ].map((dot) => ({
        series: dot.getAttribute("data-series"),
        index: Number(dot.getAttribute("data-index")),
      }));
      const endDots = [
        ...(plot?.querySelectorAll('[data-slot="resource-end-dot"]') ?? []),
      ].map((dot) => ({
        series: dot.getAttribute("data-series"),
        index: Number(dot.getAttribute("data-index")),
      }));
      const accumulatingEl = panel.querySelector(
        '[data-slot="resource-accumulating"]',
      );
      const track = accumulatingEl?.querySelector(
        '[data-slot="resource-accumulating-track"]',
      );
      const bar = accumulatingEl?.querySelector(
        '[data-slot="resource-accumulating-bar"]',
      );
      const trackBox = track?.getBoundingClientRect() ?? null;
      const barBox = bar?.getBoundingClientRect() ?? null;
      return {
        key: panel.getAttribute("data-panel"),
        title:
          panel
            .querySelector('[data-slot="resource-panel-title"]')
            ?.textContent?.trim() ?? null,
        tier: panel.getAttribute("data-tier"),
        covered: Number(panel.getAttribute("data-covered")),
        total: Number(panel.getAttribute("data-total")),
        ratio: Number(panel.getAttribute("data-ratio")),
        empty: panel.getAttribute("data-empty") === "true",
        rect: rect(panel),
        legend,
        leftAxis: readAxis("left"),
        rightAxis: readAxis("right"),
        xLabels: [
          ...panel.querySelectorAll('[data-slot="resource-xaxis-label"]'),
        ].map((element) => ({
          text: element.textContent?.trim() ?? "",
          now: element.getAttribute("data-now") === "true",
        })),
        plot: plot
          ? {
              rect: rect(plot),
              points: Number(plot.getAttribute("data-points")),
              total: Number(plot.getAttribute("data-total")),
              segments: Number(plot.getAttribute("data-segments")),
              seriesCount: Number(plot.getAttribute("data-series-count")),
              grid,
              verticalGridCount: plot.querySelectorAll(
                '[data-slot="resource-grid"][data-orientation="vertical"]',
              ).length,
              gridCount: grid.length,
              gradients,
              gradientColors,
              lines,
              isolated,
              endDots,
              areas: plot.querySelectorAll('[data-slot="resource-area"]').length,
            }
          : null,
        emptyText:
          panel
            .querySelector('[data-slot="resource-empty"]')
            ?.textContent?.trim() ?? null,
        accumulating: accumulatingEl
          ? {
              title:
                accumulatingEl
                  .querySelector('[data-slot="resource-accumulating-title"]')
                  ?.textContent?.trim() ?? null,
              detail:
                accumulatingEl
                  .querySelector('[data-slot="resource-accumulating-detail"]')
                  ?.textContent?.trim() ?? null,
              samples: accumulatingEl.getAttribute("data-samples"),
              total: accumulatingEl.getAttribute("data-total"),
              ariaNow: track?.getAttribute("aria-valuenow") ?? null,
              ariaMax: track?.getAttribute("aria-valuemax") ?? null,
              barPercent:
                trackBox && barBox && trackBox.width > 0
                  ? Number(((barBox.width / trackBox.width) * 100).toFixed(3))
                  : null,
            }
          : null,
      };
    });

    // 范围分段控件：一个胶囊容器 + 五个无边框选项。
    const rangeGroup =
      card?.querySelector('[data-slot="resource-ranges"]') ?? null;
    const groupStyle = rangeGroup ? getComputedStyle(rangeGroup) : null;
    const groupRect = rect(rangeGroup);
    const parentRect = rect(rangeGroup?.parentElement ?? null);

    return {
      present: card !== null,
      title: card?.querySelector("h2")?.textContent?.trim() ?? null,
      // 当前范围的可见文案（active chip）；`activeRange` 是契约短码。
      range:
        card?.querySelector('[data-slot="resource-range"]')?.textContent?.trim() ??
        null,
      activeRange: card?.getAttribute("data-range") ?? null,
      legacy: card?.getAttribute("data-legacy") === "true",
      rangeControl:
        rangeGroup && groupStyle && groupRect
          ? {
              count: document.querySelectorAll(
                '[data-slot="resource-ranges"]',
              ).length,
              childCount: rangeGroup.children.length,
              rect: groupRect,
              parentRect,
              display: groupStyle.display,
              flexWrap: groupStyle.flexWrap,
              alignItems: groupStyle.alignItems,
              gap: groupStyle.columnGap,
              borderRadius: groupStyle.borderTopLeftRadius,
              borderWidth: groupStyle.borderTopWidth,
              borderStyle: groupStyle.borderTopStyle,
              padding: {
                top: groupStyle.paddingTop,
                right: groupStyle.paddingRight,
                bottom: groupStyle.paddingBottom,
                left: groupStyle.paddingLeft,
              },
              overflowX: groupStyle.overflowX,
              scrollWidth: rangeGroup.scrollWidth,
              clientWidth: rangeGroup.clientWidth,
            }
          : null,
      chips: [
        ...(card?.querySelectorAll(
          '[data-slot="resource-ranges"] [data-range]',
        ) ?? []),
      ].map((chip) => {
        const style = getComputedStyle(chip);
        return {
          range: chip.getAttribute("data-range"),
          active: chip.getAttribute("data-active") === "true",
          pressed: chip.getAttribute("aria-pressed"),
          disabled:
            chip.hasAttribute("disabled") ||
            chip.getAttribute("aria-disabled") === "true",
          title: chip.getAttribute("title"),
          text: chip.textContent?.trim() ?? "",
          rect: rect(chip),
          borderWidth: style.borderTopWidth,
          borderStyle: style.borderTopStyle,
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          borderRadius: style.borderTopLeftRadius,
          fontSize: style.fontSize,
          fontWeight: style.fontWeight,
          paddingLeft: style.paddingLeft,
          paddingRight: style.paddingRight,
          backgroundColor: style.backgroundColor,
          backgroundAlpha: alphaOf(style.backgroundColor),
          color: style.color,
          opacity: style.opacity,
          cursor: style.cursor,
        };
      }),
      legacyNote:
        card
          ?.querySelector('[data-slot="resource-range-legacy"]')
          ?.textContent?.trim() ?? null,
      loading: card?.querySelector('[data-slot="resource-loading"]') !== null,
      error:
        card?.querySelector('[data-slot="resource-error"]')?.textContent?.trim() ??
        null,
      panels,
      cards: {
        overview: rect(document.querySelector('[data-slot="detail-overview"]')),
        latency: rect(document.querySelector('[data-slot="detail-latency-trend"]')),
        resource: rect(card),
        runtime: rect(document.querySelector('[data-slot="detail-runtime"]')),
        billing: rect(document.querySelector('[data-slot="detail-billing"]')),
      },
      layout: {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        innerWidth: window.innerWidth,
        bodyScrollWidth: document.body.scrollWidth,
      },
    };
  });
}

/**
 * 范围分段控件的视觉 / 几何断言：单胶囊、无逐项边框、选中无 outline、
 * 390 不撑破父容器。`disabled` 模式额外检查禁用透明度与 title。
 */
function assertRangeSegmented(
  label,
  data,
  { width, expectDisabled = false } = {},
) {
  const control = data.rangeControl;
  const chips = data.chips;
  check(
    `${label}: 只有一个胶囊容器，内部五个选项`,
    control !== null &&
      control.count === 1 &&
      control.childCount === 5 &&
      chips.length === 5,
    JSON.stringify({
      count: control?.count,
      children: control?.childCount,
      chips: chips.map((chip) => chip.range),
    }),
  );
  check(
    `${label}: 单胶囊外框：inline-flex / nowrap / 1px 边框 / 2px 内边距`,
    control !== null &&
      (control.display === "inline-flex" || control.display === "flex") &&
      control.flexWrap === "nowrap" &&
      control.borderWidth === "1px" &&
      control.borderStyle === "solid" &&
      parseFloat(control.borderRadius) >= 100 &&
      control.padding.top === "2px" &&
      control.padding.right === "2px" &&
      control.padding.bottom === "2px" &&
      control.padding.left === "2px",
    JSON.stringify(control),
  );
  check(
    `${label}: 每个选项 28px 高 / 10px 内边距 / 12px 字 / 6px 圆角`,
    chips.every(
      (chip) =>
        chip.rect !== null &&
        approx(chip.rect.height, 28, 0.5) &&
        chip.paddingLeft === "10px" &&
        chip.paddingRight === "10px" &&
        chip.fontSize === "12px" &&
        chip.borderRadius !== "0px" &&
        parseFloat(chip.borderRadius) >= 4 &&
        parseFloat(chip.borderRadius) <= 12,
    ),
    JSON.stringify(
      chips.map((chip) => ({
        range: chip.range,
        height: chip.rect?.height,
        padding: [chip.paddingLeft, chip.paddingRight],
        font: chip.fontSize,
        radius: chip.borderRadius,
      })),
    ),
  );
  check(
    `${label}: 选项没有逐项边框、没有 outline`,
    chips.every(
      (chip) =>
        chip.borderWidth === "0px" && chip.outlineStyle === "none",
    ),
    JSON.stringify(
      chips.map((chip) => ({
        range: chip.range,
        border: chip.borderWidth,
        outline: [chip.outlineStyle, chip.outlineWidth],
      })),
    ),
  );
  check(
    `${label}: 选中项只有浅色底，不是独立描边胶囊`,
    chips.length === 5 &&
      chips.filter((chip) => chip.active).length === 1 &&
      chips
        .filter((chip) => chip.active)
        .every(
          (chip) =>
            chip.pressed === "true" &&
            chip.backgroundAlpha > 0.05 &&
            chip.backgroundAlpha < 0.2 &&
            chip.borderWidth === "0px" &&
            chip.outlineStyle === "none",
        ) &&
      chips
        .filter((chip) => !chip.active)
        .every(
          (chip) =>
            chip.pressed === "false" &&
            chip.backgroundAlpha <= 0.02,
        ),
    JSON.stringify(
      chips.map((chip) => ({
        range: chip.range,
        active: chip.active,
        pressed: chip.pressed,
        bg: chip.backgroundColor,
        alpha: chip.backgroundAlpha,
        border: chip.borderWidth,
      })),
    ),
  );
  check(
    `${label}: 控件不超出父容器、文档无横向溢出`,
    control !== null &&
      control.parentRect !== null &&
      control.rect !== null &&
      control.rect.left >= control.parentRect.left - 0.5 &&
      control.rect.right <= control.parentRect.right + 0.5 &&
      control.rect.width <= control.parentRect.width + 0.5 &&
      control.scrollWidth <= control.clientWidth + 1 &&
      overflowOk(data.layout, width),
    JSON.stringify({
      control: control?.rect,
      parent: control?.parentRect,
      scroll: [control?.scrollWidth, control?.clientWidth],
      layout: data.layout,
    }),
  );

  if (expectDisabled) {
    check(
      `${label}: 旧后端禁用非当前范围，title 说明且不可点`,
      chips.filter((chip) => chip.range !== "24h").every(
        (chip) =>
          chip.disabled === true &&
          chip.rect !== null &&
          Number(chip.opacity) <= 0.55 &&
          chip.cursor === "not-allowed" &&
          chip.title === zh.publicStatus.detail.resourceRangeLegacy,
      ) &&
        chips.find((chip) => chip.range === "24h")?.disabled === false,
      JSON.stringify(
        chips.map((chip) => ({
          range: chip.range,
          disabled: chip.disabled,
          opacity: chip.opacity,
          cursor: chip.cursor,
          title: chip.title,
        })),
      ),
    );
  }
}

/* ------------------------------------------------------------------ */
/* 独立展示格式（不 import 被测 lib，避免拿实现当预期）                */
/* ------------------------------------------------------------------ */

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

function bytesText(value) {
  if (!value || value < 1) return "0 B";
  const index = Math.min(
    BYTE_UNITS.length - 1,
    Math.max(0, Math.floor(Math.log(value) / Math.log(1024))),
  );
  const scaled = value / 1024 ** index;
  const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  const fixed = scaled.toFixed(digits);
  const text = fixed.includes(".")
    ? fixed.replace(/0+$/, "").replace(/\.$/, "")
    : fixed;
  return `${text} ${BYTE_UNITS[index]}`;
}

function rateText(value) {
  return `${bytesText(value)}/s`;
}

function percentText(value) {
  return String(Math.round(value * 10) / 10);
}

function loadText(value) {
  return value < 10 ? value.toFixed(2) : value.toFixed(1);
}

function approx(left, right, tolerance = 1) {
  return (
    typeof left === "number" &&
    typeof right === "number" &&
    Math.abs(left - right) <= tolerance
  );
}

const PANEL_KEYS = ["cpu", "memory", "disk", "network", "connProcess"];

function assertPanelShell(run, data) {
  const label = run.label;
  const plots = data.panels.map((panel) => panel.plot?.rect ?? null);
  const basePlot = plots[0];

  check(
    `${label}: 5 张纵向面板`,
    JSON.stringify(data.panels.map((panel) => panel.key)) ===
      JSON.stringify(PANEL_KEYS),
    JSON.stringify(data.panels.map((panel) => panel.key)),
  );
  check(
    `${label}: 每张面板都有绘图区`,
    plots.every((plot) => plot !== null),
    JSON.stringify(plots),
  );
  check(
    `${label}: 图高 1440=150 / 390=120`,
    plots.every(
      (plot) => plot !== null && approx(plot.height, run.width === 1440 ? 150 : 120, 1),
    ),
    JSON.stringify(plots.map((plot) => plot?.height)),
  );
  check(
    `${label}: 左轴 68px / 右轴 36px（无右轴也占位）`,
    data.panels.every(
      (panel) =>
        approx(panel.leftAxis?.width, 68, 0.5) &&
        approx(panel.rightAxis?.width, 36, 0.5),
    ),
    JSON.stringify(
      data.panels.map((panel) => [panel.leftAxis?.width, panel.rightAxis?.width]),
    ),
  );
  check(
    `${label}: 五张图 x 轴逐像素对齐`,
    basePlot !== null &&
      plots.every(
        (plot) =>
          plot !== null &&
          approx(plot.left, basePlot.left, 1) &&
          approx(plot.right, basePlot.right, 1) &&
          approx(plot.width, basePlot.width, 1),
      ),
    JSON.stringify(plots),
  );
  // 7 天 / 30 天窗口跨午夜，x 轴改用月日；24 小时内仍是钟点。
  const dateAxis =
    data.activeRange === "7d" || data.activeRange === "30d";
  const tickPattern = dateAxis ? /^\d{2}\/\d{2}$/ : /^\d{2}:\d{2}$/;
  check(
    `${label}: x 轴 4 个时刻 + 现在`,
    data.panels.every(
      (panel) =>
        panel.xLabels.length === 5 &&
        panel.xLabels.slice(0, 4).every((item) => tickPattern.test(item.text)) &&
        panel.xLabels[4].now === true &&
        panel.xLabels[4].text === zh.publicStatus.detail.now,
    ),
    JSON.stringify(data.panels.map((panel) => panel.xLabels)),
  );
  check(
    `${label}: y 轴 4 档、仅 3 条水平虚线网格`,
    data.panels.every(
      (panel) =>
        panel.leftAxis?.ticks.length === 4 &&
        (panel.rightAxis === null ||
          panel.rightAxis.ticks.length === 0 ||
          panel.rightAxis.ticks.length === 4) &&
        panel.plot?.gridCount === 3 &&
        panel.plot?.verticalGridCount === 0 &&
        panel.plot?.grid.every(
          (grid) =>
            grid.orientation === "horizontal" &&
            grid.borderTopStyle === "dashed",
        ),
    ),
    JSON.stringify(
      data.panels.map((panel) => ({
        left: panel.leftAxis?.ticks.length,
        right: panel.rightAxis?.ticks.length,
        grid: panel.plot?.gridCount,
      })),
    ),
  );
  const AREA_COUNT = {
    cpu: 1,
    memory: 1,
    disk: 1,
    network: 2,
    connProcess: 1,
  };
  check(
    `${label}: 面积渐变 0.24→0、线 1.5px`,
    data.panels.every(
      (panel) =>
        panel.plot !== null &&
        panel.plot.gradients.length === AREA_COUNT[panel.key] &&
        panel.plot.gradients.every(
          (stops) => JSON.stringify(stops) === JSON.stringify(["0.24", "0"]),
        ) &&
        panel.plot.lines.every((line) => line.strokeWidth === "1.5"),
    ),
    JSON.stringify(
      data.panels.map((panel) => ({
        gradients: panel.plot?.gradients,
        strokes: panel.plot?.lines.map((line) => line.strokeWidth),
      })),
    ),
  );
  check(
    `${label}: 面板间距 12px`,
    data.panels.every(
      (panel, index) =>
        index === 0 ||
        approx(
          panel.rect.top - data.panels[index - 1].rect.bottom,
          12,
          0.5,
        ),
    ),
    JSON.stringify(
      data.panels.map((panel, index) =>
        index === 0
          ? null
          : Number(
              (panel.rect.top - data.panels[index - 1].rect.bottom).toFixed(2),
            ),
      ),
    ),
  );
  check(
    `${label}: 无横向溢出`,
    overflowOk(data.layout, run.width),
    JSON.stringify(data.layout),
  );
}

function assertFullReadings(run, data) {
  const label = run.label;
  const detail = zh.publicStatus.detail;
  const [cpu, memory, disk, network, conn] = data.panels;

  check(
    `${label}: 面板标题`,
    cpu.title === detail.resourcePanelCpuLoad &&
      memory.title ===
        `${detail.resourcePanelMemory} · ${bytesText(960 * MIB)}` &&
      disk.title === `${detail.resourcePanelDisk} · ${bytesText(Math.round(39.1 * GIB))}` &&
      network.title === detail.resourcePanelNetwork &&
      conn.title === detail.resourcePanelConnProcess,
    JSON.stringify(data.panels.map((panel) => panel.title)),
  );

  check(
    `${label}: CPU 头部 ■ CPU 0.6% ■ 负载 0.03`,
    cpu.legend.length === 2 &&
      cpu.legend[0].reading === `${percentText(0.6)}%` &&
      cpu.legend[1].reading === loadText(0.03),
    JSON.stringify(cpu.legend),
  );
  check(
    `${label}: 内存头部 ■ 内存 419 MB / 960 MB`,
    memory.legend.length === 1 &&
      memory.legend[0].reading ===
        `${bytesText(419 * MIB)} / ${bytesText(960 * MIB)}`,
    JSON.stringify(memory.legend),
  );
  check(
    `${label}: 硬盘头部 ■ 已用 6.19 GB / 39.1 GB`,
    disk.legend.length === 1 &&
      disk.legend[0].reading ===
        `${bytesText(Math.round(6.19 * GIB))} / ${bytesText(Math.round(39.1 * GIB))}`,
    JSON.stringify(disk.legend),
  );
  check(
    `${label}: 网络头部 ■ 末点 ↓ 2.3 KB/s ■ 末点 ↑ 3.7 KB/s`,
    network.legend.length === 2 &&
      network.legend[0].reading === rateText(Math.round(2.3 * 1024)) &&
      network.legend[1].reading === rateText(Math.round(3.7 * 1024)),
    JSON.stringify(network.legend),
  );
  check(
    `${label}: 连接头部 ■ TCP 34 ■ 进程 116`,
    conn.legend.length === 2 &&
      conn.legend[0].reading === "34" &&
      conn.legend[1].reading === "116",
    JSON.stringify(conn.legend),
  );

  check(
    `${label}: CPU 双轴（左 ≥4%、右负载）`,
    cpu.leftAxis?.kind === "percent" &&
      cpu.leftAxis.ticks.length === 4 &&
      cpu.leftAxis.ticks[3].value >= 4 &&
      cpu.rightAxis?.kind === "load" &&
      cpu.rightAxis.ticks.length === 4 &&
      JSON.stringify(cpu.plot?.lines.map((line) => [line.series, line.axis])) ===
        JSON.stringify([
          ["cpu", "left"],
          ["load", "right"],
        ]),
    JSON.stringify({ left: cpu.leftAxis, right: cpu.rightAxis, lines: cpu.plot?.lines }),
  );
  check(
    `${label}: 内存 / 硬盘轴 0–total`,
    memory.leftAxis?.kind === "bytes" &&
      memory.leftAxis.ticks[3].label === bytesText(960 * MIB) &&
      memory.plot?.lines.length === 1 &&
      disk.leftAxis?.kind === "bytes" &&
      disk.leftAxis.ticks[3].label === bytesText(Math.round(39.1 * GIB)) &&
      disk.plot?.lines.length === 1,
    JSON.stringify({ memory: memory.leftAxis, disk: disk.leftAxis }),
  );
  check(
    `${label}: 网络对数轴（地板 1 KB/s，4 档）`,
    network.leftAxis?.kind === "rate" &&
      network.leftAxis.log === true &&
      Number(network.leftAxis.bottom) === 1024 &&
      network.leftAxis.ticks.length === 4 &&
      network.leftAxis.ticks.every(
        (tick, index) => index === 0 || tick.value > network.leftAxis.ticks[index - 1].value,
      ) &&
      network.plot?.lines.length === 2,
    JSON.stringify(network.leftAxis),
  );
  check(
    `${label}: 连接 / 进程双轴、4 档整数刻度`,
    conn.leftAxis?.kind === "count" &&
      conn.rightAxis?.kind === "count" &&
      conn.leftAxis.ticks.length === 4 &&
      conn.rightAxis.ticks.length === 4 &&
      [...conn.leftAxis.ticks, ...conn.rightAxis.ticks].every((tick) =>
        Number.isInteger(tick.value),
      ) &&
      JSON.stringify(conn.plot?.lines.map((line) => [line.series, line.axis])) ===
        JSON.stringify([
          ["conn", "left"],
          ["process", "right"],
        ]),
    JSON.stringify({ left: conn.leftAxis, right: conn.rightAxis, lines: conn.plot?.lines }),
  );

  check(
    `${label}: 页面标题 / 范围与整宽卡片`,
    data.title === detail.resourceTrend &&
      data.range === detail.resourceRange &&
      data.cards.resource !== null &&
      (run.width === 390
        ? data.cards.resource.left <= data.cards.overview.left + 1 &&
          data.cards.resource.right >= data.cards.overview.right - 1
        : data.cards.resource.top >= data.cards.runtime.bottom - 1),
    JSON.stringify({ title: data.title, range: data.range, cards: data.cards }),
  );
}

const PANEL_VIEWS = [
  { width: 1440, height: 1000, theme: "light", label: "1440-light" },
  { width: 1440, height: 1000, theme: "dark", label: "1440-dark" },
  { width: 390, height: 844, theme: "light", label: "390-light" },
  { width: 390, height: 844, theme: "dark", label: "390-dark" },
];

/* 完整数据：1440 / 390 × 亮 / 暗。 */
for (const view of PANEL_VIEWS) {
  const label = `panels-full-${view.label}`;
  const { context, page, consoleErrors } = await openDetail({
    scenario: "data",
    ...view,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const data = await measureDetail(page);
    report.metrics[label] = data;
    assertPanelShell({ ...view, label }, data);
    assertFullReadings({ ...view, label }, data);
    check(
      `${label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shotSection(card, `${label}-card`);
    await shot(page, `${label}-page`);
  } finally {
    await context.close();
  }
}

/* 1 小时缺口：每张面板、每条线都断成两段。 */
for (const view of PANEL_VIEWS) {
  const label = `panels-hour-gap-${view.label}`;
  const { context, page, consoleErrors } = await openDetail({
    scenario: "hourGap",
    ...view,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const data = await measureDetail(page);
    report.metrics[label] = data;
    assertPanelShell({ ...view, label }, data);
    const lines = data.panels.flatMap((panel) => panel.plot?.lines ?? []);
    check(
      `${label}: 1 小时缺口让每条线断成两段`,
      lines.length === 8 &&
        lines.every((line) => line.segments === 2 && line.moves === 2),
      JSON.stringify(lines.map((line) => [line.series, line.segments])),
    );
    check(
      `${label}: 断线处不插值 / 不连 0（路径有两个 M）`,
      data.panels.every(
        (panel) =>
          (panel.plot?.lines.length ?? 0) === 0 ||
          panel.plot.lines.every((line) => line.segments === 2),
      ),
      JSON.stringify(data.panels.map((panel) => panel.plot?.lines)),
    );
    check(
      `${label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shotSection(card, `${label}-card`);
    await shot(page, `${label}-page`);
  } finally {
    await context.close();
  }
}

/* 稀疏点：30 / 288 全是孤立点，只画 2px 圆、不连线。 */
for (const view of PANEL_VIEWS) {
  const label = `panels-sparse-30-${view.label}`;
  const { context, page, consoleErrors } = await openDetail({
    scenario: "sparse30",
    ...view,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const data = await measureDetail(page);
    report.metrics[label] = data;
    check(
      `${label}: 稀疏档仍画坐标轴`,
      data.panels.length === 5 &&
        data.panels.every(
          (panel) =>
            panel.tier === "sparse" &&
            panel.plot !== null &&
            panel.leftAxis?.ticks.length === 4,
        ),
      JSON.stringify(data.panels.map((panel) => [panel.key, panel.tier])),
    );
    check(
      `${label}: 孤立点只画点、不连线 / 不铺面积`,
      data.panels.every(
        (panel) =>
          panel.plot !== null &&
          panel.plot.lines.length === 0 &&
          panel.plot.areas === 0 &&
          panel.plot.endDots.length === 0,
      ),
      JSON.stringify(
        data.panels.map((panel) => ({
          lines: panel.plot?.lines.length,
          areas: panel.plot?.areas,
          dots: panel.plot?.endDots.length,
        })),
      ),
    );
    check(
      `${label}: 每条序列 30 个孤立点`,
      data.panels.every((panel) => {
        const counts = {};
        for (const dot of panel.plot?.isolated ?? []) {
          counts[dot.series] = (counts[dot.series] ?? 0) + 1;
        }
        return (
          Object.keys(counts).length > 0 &&
          Object.values(counts).every((count) => count === 30)
        );
      }),
      JSON.stringify(
        data.panels.map((panel) => panel.plot?.isolated.length),
      ),
    );
    check(
      `${label}: 无横向溢出`,
      overflowOk(data.layout, view.width),
      JSON.stringify(data.layout),
    );
    check(
      `${label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shotSection(card, `${label}-card`);
    await shot(page, `${label}-page`);
  } finally {
    await context.close();
  }
}

/* 积累态：1 / 288，每张面板各自进入「数据积累中」。 */
const ACCUMULATING_VIEWS = [
  ...PANEL_VIEWS,
  { width: 390, height: 844, theme: "dark", label: "390-dark-en", locale: "en" },
];
for (const view of ACCUMULATING_VIEWS) {
  const label = `panels-accumulating-1of288-${view.label}`;
  const { context, page, consoleErrors } = await openDetail({
    scenario: "accumulating",
    ...view,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const data = await measureDetail(page);
    report.metrics[label] = data;
    check(
      `${label}: 五张面板都进入积累态`,
      data.panels.length === 5 &&
        data.panels.every(
          (panel) =>
            panel.tier === "accumulating" &&
            panel.accumulating !== null &&
            panel.plot === null &&
            panel.emptyText === null,
        ),
      JSON.stringify(
        data.panels.map((panel) => [panel.key, panel.tier, panel.plot, panel.emptyText]),
      ),
    );
    check(
      `${label}: 积累态不画坐标轴 / 假线`,
      data.panels.every(
        (panel) =>
          panel.plot === null &&
          panel.leftAxis === null &&
          panel.rightAxis === null &&
          panel.xLabels.length === 0,
      ),
      JSON.stringify(data.panels.map((panel) => panel.xLabels)),
    );
    check(
      `${label}: 积累文案与进度条读数`,
      data.panels.every(
        (panel) =>
          panel.accumulating.samples === "1" &&
          panel.accumulating.total === String(COUNT) &&
          panel.accumulating.ariaNow === "1" &&
          panel.accumulating.ariaMax === String(COUNT) &&
          Number(panel.accumulating.barPercent) > 0 &&
          Number(panel.accumulating.barPercent) < 10,
      ),
      JSON.stringify(data.panels.map((panel) => panel.accumulating)),
    );
    check(
      `${label}: 无横向溢出`,
      overflowOk(data.layout, view.width),
      JSON.stringify(data.layout),
    );
    check(
      `${label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shotSection(card, `${label}-card`);
    await shot(page, `${label}-page`);
  } finally {
    await context.close();
  }
}

/* 连接 / 进程缺失：开关关闭时第五张面板不出现，剩 4 张。 */
for (const view of PANEL_VIEWS) {
  const label = `panels-conn-missing-${view.label}`;
  const { context, page, consoleErrors } = await openDetail({
    scenario: "noConn",
    ...view,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const data = await measureDetail(page);
    report.metrics[label] = data;
    check(
      `${label}: 连接 / 进程缺失时只有 4 张面板`,
      JSON.stringify(data.panels.map((panel) => panel.key)) ===
        JSON.stringify(["cpu", "memory", "disk", "network"]),
      JSON.stringify(data.panels.map((panel) => panel.key)),
    );
    check(
      `${label}: 前四张面板照常画图`,
      data.panels.every(
        (panel) => panel.plot !== null && panel.plot.lines.length > 0,
      ),
      JSON.stringify(data.panels.map((panel) => panel.plot?.lines.length)),
    );
    check(
      `${label}: 无横向溢出`,
      overflowOk(data.layout, view.width),
      JSON.stringify(data.layout),
    );
    check(
      `${label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shotSection(card, `${label}-card`);
    await shot(page, `${label}-page`);
  } finally {
    await context.close();
  }
}

/* 当前桶缺口：头部读最后有效采样，并标出时间。 */
{
  const label = "panels-current-empty-1440-light";
  const { context, page, consoleErrors } = await openDetail({
    scenario: "currentEmpty",
    width: 1440,
    height: 1000,
    theme: "light",
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const data = await measureDetail(page);
    report.metrics[label] = data;
    const lastIndex = COUNT - 2;
    // coverageFixture 的 CPU 值是 22 + i % 7，不是 DATA_METRICS 的波形。
    const expectedCpu = percentText(22 + (lastIndex % 7));
    check(
      `${label}: CPU 头部回退到最后有效采样`,
      data.panels[0].legend[0].lastTime === String(TIMES[lastIndex]) &&
        data.panels[0].legend[0].reading === `${expectedCpu}%` &&
        data.panels[0].legend[0].title ===
          zh.publicStatus.detail.resourceLastAt.replace(
            "{time}",
            utc8Clock(TIMES[lastIndex]),
          ),
      JSON.stringify(data.panels[0].legend),
    );
    check(
      `${label}: 内存 / 硬盘头部也标出最后采样时间`,
      data.panels[1].legend[0].lastTime === String(TIMES[lastIndex]) &&
        data.panels[2].legend[0].lastTime === String(TIMES[lastIndex]),
      JSON.stringify([data.panels[1].legend, data.panels[2].legend]),
    );
    check(
      `${label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shotSection(card, `${label}-card`);
    await shot(page, `${label}-page`);
  } finally {
    await context.close();
  }
}

/* 部分字段缺失：内存空态；第五张面板不出现。 */
{
  const label = "panels-partial-1440-light";
  const { context, page, consoleErrors } = await openDetail({
    scenario: "partial",
    width: 1440,
    height: 1000,
    theme: "light",
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const data = await measureDetail(page);
    report.metrics[label] = data;
    check(
      `${label}: 只有 4 张面板（无连接 / 进程）`,
      data.panels.length === 4,
      JSON.stringify(data.panels.map((panel) => panel.key)),
    );
    check(
      `${label}: 内存全 null 显示空态，不画假线`,
      data.panels[1].empty === true &&
        data.panels[1].emptyText === zh.publicStatus.detail.resourceEmpty &&
        data.panels[1].plot === null &&
        data.panels[1].legend[0]?.reading === "—",
      JSON.stringify(data.panels[1]),
    );
    check(
      `${label}: 硬盘仍按有效段画线`,
      data.panels[2].plot !== null &&
        data.panels[2].plot.lines.length === 1 &&
        data.panels[2].plot.lines[0].segments > 1,
      JSON.stringify(data.panels[2].plot?.lines),
    );
    check(
      `${label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shotSection(card, `${label}-card`);
    await shot(page, `${label}-page`);
  } finally {
    await context.close();
  }
}

/* 空数组：面板与头部仍在，但全部空态，不画假线。 */
{
  const label = "panels-empty-390-light";
  const { context, page, consoleErrors } = await openDetail({
    scenario: "empty",
    width: 390,
    height: 844,
    theme: "light",
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const data = await measureDetail(page);
    report.metrics[label] = data;
    check(
      `${label}: 空数组仍是 4 张面板、全部空态`,
      data.panels.length === 4 &&
        data.panels.every(
          (panel) =>
            panel.empty === true &&
            panel.emptyText === zh.publicStatus.detail.resourceEmpty &&
            panel.plot === null,
        ),
      JSON.stringify(
        data.panels.map((panel) => [panel.key, panel.empty, panel.emptyText]),
      ),
    );
    check(
      `${label}: 空态头部读数全是 —`,
      data.panels.every((panel) =>
        panel.legend.every((item) => item.reading === "—"),
      ),
      JSON.stringify(data.panels.map((panel) => panel.legend)),
    );
    check(
      `${label}: 无横向溢出`,
      overflowOk(data.layout, 390),
      JSON.stringify(data.layout),
    );
    check(
      `${label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shotSection(card, `${label}-card`);
    await shot(page, `${label}-page`);
  } finally {
    await context.close();
  }
}

/* metrics_24h 为 null：整块资源趋势不渲染，页面布局保持原状。 */
for (const view of PANEL_VIEWS) {
  const label = `panels-none-${view.label}`;
  const { context, page, consoleErrors } = await openDetail({
    scenario: "none",
    ...view,
  });
  try {
    const data = await measureDetail(page);
    report.metrics[label] = data;
    check(
      `${label}: metrics_24h 为 null 时整块资源趋势不渲染`,
      data.present === false &&
        data.cards.resource === null &&
        (await page.locator('[data-slot="detail-resource-trend"]').count()) === 0,
      JSON.stringify({ present: data.present, resource: data.cards.resource }),
    );
    check(
      `${label}: 无横向溢出`,
      overflowOk(data.layout, view.width),
      JSON.stringify(data.layout),
    );
    check(
      `${label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shot(page, `${label}-page`);
  } finally {
    await context.close();
  }
}

/* 英文完整数据：更长的图例 / 标题在 390 下允许换行，但不能溢出。 */
{
  const label = "panels-full-390-light-en";
  const { context, page, consoleErrors } = await openDetail({
    scenario: "data",
    width: 390,
    height: 844,
    theme: "light",
    locale: "en",
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const data = await measureDetail(page);
    report.metrics[label] = data;
    check(
      `${label}: 英文范围标签 1h / 6h / 1d / 7d / 30d`,
      data.range === en.publicStatus.detail.resourceRange &&
        data.range === "1d" &&
        JSON.stringify(data.chips.map((chip) => chip.text)) ===
          JSON.stringify(["1h", "6h", "1d", "7d", "30d"]),
      JSON.stringify({ range: data.range, chips: data.chips.map((chip) => chip.text) }),
    );
    check(
      `${label}: 英文面板标题与图例`,
      data.panels[0].title === en.publicStatus.detail.resourcePanelCpuLoad &&
        data.panels[3].title === en.publicStatus.detail.resourcePanelNetwork &&
        data.panels[4].title === en.publicStatus.detail.resourcePanelConnProcess &&
        data.panels[3].legend[0].reading === rateText(Math.round(2.3 * 1024)),
      JSON.stringify(data.panels.map((panel) => panel.title)),
    );
    check(
      `${label}: 无横向溢出`,
      overflowOk(data.layout, 390),
      JSON.stringify(data.layout),
    );
    check(
      `${label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shotSection(card, `${label}-card`);
    await shot(page, `${label}-page`);
  } finally {
    await context.close();
  }
}


/* ------------------------------------------------------------------ */
/* 时间范围：5 个 chip、点数、请求参数、缓存                            */
/* ------------------------------------------------------------------ */

{
  const label = "ranges";
  const { context, page, consoleErrors, rangeRequests } = await openDetail({
    scenario: "data",
    width: 1440,
    height: 1000,
    theme: "light",
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const initial = await measureDetail(page);
    report.metrics[`${label}-initial-1440-light`] = initial;

    check(
      `${label}: 默认 24 小时，5 个选项顺序正确`,
      initial.activeRange === "24h" &&
        initial.range === RANGE_LABELS["24h"] &&
        JSON.stringify(initial.chips.map((chip) => chip.range)) ===
          JSON.stringify(RANGE_ORDER) &&
        initial.chips.filter((chip) => chip.active).length === 1 &&
        initial.chips.find((chip) => chip.active)?.range === "24h",
      JSON.stringify({ active: initial.activeRange, chips: initial.chips }),
    );
    check(
      `${label}: 标签 1 小时 / 6 小时 / 1 天 / 7 天 / 30 天`,
      RANGE_LABELS["24h"] === "1 天" &&
        JSON.stringify(initial.chips.map((chip) => chip.text)) ===
          JSON.stringify(RANGE_ORDER.map((range) => RANGE_LABELS[range])),
      JSON.stringify(initial.chips.map((chip) => chip.text)),
    );
    assertRangeSegmented(`${label}-initial`, initial, { width: 1440 });
    check(
      `${label}: 24 小时首屏零 metrics 请求（用详情 metrics_24h）`,
      rangeRequests.length === 0 && initial.panels.every((panel) => panel.total === 288),
      JSON.stringify({ requests: rangeRequests, totals: initial.panels.map((panel) => panel.total) }),
    );
    for (const range of ["6h", "1h", "7d", "30d"]) {
      await selectRange(page, range);
      await card.scrollIntoViewIfNeeded();
      const data = await measureDetail(page);
      report.metrics[`${label}-${range}-1440-light`] = data;
      const count = rangeCount(range);

      check(
        `${label}-${range}: 当前范围选项 / 标题右侧读数`,
        data.activeRange === range &&
          data.range === RANGE_LABELS[range] &&
          data.chips.find((chip) => chip.active)?.range === range,
        JSON.stringify({ active: data.activeRange, range: data.range, chips: data.chips }),
      );
      check(
        `${label}-${range}: 请求参数 range=${range}，只发一次`,
        rangeRequests.filter((item) => item === range).length === 1,
        JSON.stringify(rangeRequests),
      );
      check(
        `${label}-${range}: ${count} 个点（面板 / 绘图区 / 每条线）`,
        data.panels.length === 5 &&
          data.panels.every(
            (panel) =>
              panel.total === count &&
              panel.plot?.total === count &&
              (panel.plot?.lines.length ?? 0) > 0 &&
              panel.plot.lines.every((line) => line.points === count),
          ),
        JSON.stringify({
          totals: data.panels.map((panel) => panel.total),
          plotTotals: data.panels.map((panel) => panel.plot?.total),
          linePoints: data.panels.map((panel) => panel.plot?.lines.map((line) => line.points)),
        }),
      );
      check(
        `${label}-${range}: 5 张面板、坐标轴、对齐与无溢出`,
        data.panels.length === 5 &&
          data.panels.every(
            (panel) =>
              panel.leftAxis?.ticks.length === 4 &&
              panel.plot?.gridCount === 3 &&
              panel.plot?.lines.every((line) => line.strokeWidth === "1.5"),
          ) &&
          overflowOk(data.layout, 1440),
        JSON.stringify(data.layout),
      );
      check(
        `${label}-${range}: 无控制台 / 页面异常`,
        consoleErrors.length === 0,
        consoleErrors.join(" | "),
      );

      if (range === "7d" || range === "30d") {
        check(
          `${label}-${range}: 7 天以上 x 轴用月日`,
          data.panels.every((panel) =>
            panel.xLabels
              .slice(0, 4)
              .every((item) => /^\d{2}\/\d{2}$/.test(item.text)),
          ),
          JSON.stringify(data.panels[0].xLabels),
        );
      }
    }

    // 切回已加载范围：缓存命中，不再发请求。
    const beforeCache = rangeRequests.filter((item) => item === "6h").length;
    await selectRange(page, "6h");
    await page.waitForTimeout(120);
    const afterCache = rangeRequests.filter((item) => item === "6h").length;
    check(
      `${label}: 切回已加载的 6 小时不重复请求`,
      beforeCache === 1 && afterCache === 1,
      JSON.stringify({ beforeCache, afterCache, requests: rangeRequests }),
    );

    // 24 小时始终用详情数据，不会为同一窗口再打一次端点。
    await selectRange(page, "24h");
    check(
      `${label}: 切回 24 小时不发 metrics 请求`,
      !rangeRequests.includes("24h") && (await measureDetail(page)).activeRange === "24h",
      JSON.stringify(rangeRequests),
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 范围分段控件：1440 / 390 × 亮 / 暗 × 每个范围选中                   */
/* ------------------------------------------------------------------ */

for (const view of PANEL_VIEWS) {
  const { context, page, consoleErrors, rangeRequests } = await openDetail({
    scenario: "data",
    ...view,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    // 默认 24h 先拍，再依次点击其余四个范围；每个范围各一张控件特写和
    // 一张完整卡片，亮暗 / 1440 / 390 全覆盖。
    for (const range of ["24h", "1h", "6h", "7d", "30d"]) {
      if (range !== "24h") {
        await selectRange(page, range);
      }
      await page.mouse.move(0, 0);
      await page.waitForTimeout(250);
      const data = await measureDetail(page);
      report.metrics[`range-segmented-${view.label}-${range}`] = {
        activeRange: data.activeRange,
        range: data.range,
        rangeControl: data.rangeControl,
        chips: data.chips,
        layout: data.layout,
      };
      check(
        `${view.label}-${range}: 点击后 range 与请求参数正确`,
        data.activeRange === range &&
          data.range === RANGE_LABELS[range] &&
          data.chips.filter((chip) => chip.active).length === 1 &&
          data.chips.find((chip) => chip.active)?.range === range &&
          (range === "24h"
            ? rangeRequests.length === 0
            : rangeRequests.filter((item) => item === range).length === 1) &&
          (range === "24h" || rangeRequests.at(-1) === range),
        JSON.stringify({
          active: data.activeRange,
          range: data.range,
          requests: rangeRequests,
        }),
      );
      assertRangeSegmented(`${view.label}-${range}`, data, {
        width: view.width,
      });
      await shotElement(
        page.locator('[data-slot="resource-ranges"]'),
        `range-control-${view.label}-${range}`,
      );
      await shotSection(card, `range-card-${view.label}-${range}`);
      if (range === "24h") {
        await shot(page, `range-page-${view.label}-24h`);
      }
    }
    check(
      `${view.label}-ranges: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* Tooltip：CPU / 网络 / 连接、缺失值、准线、视口避让                    */
/* ------------------------------------------------------------------ */

{
  const { context, page, consoleErrors } = await openDetail({
    scenario: "data",
    width: 1440,
    height: 1000,
    theme: "light",
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();

    const cases = [
      {
        panel: "cpu",
        index: 278,
        rows: [
          { series: "cpu", value: `${percentText(cpuValue(278))}%` },
          { series: "load", value: loadText(loadValue(278)) },
        ],
        shot: "tooltip-cpu-1440-light",
      },
      {
        panel: "network",
        index: 100,
        rows: [
          { series: "rx", value: rateText(rxValue(100)) },
          { series: "tx", value: rateText(txValue(100)) },
        ],
        shot: "tooltip-network-1440-light",
      },
      {
        panel: "connProcess",
        index: 50,
        rows: [
          { series: "conn", value: String(Math.round(connValue(50))) },
          { series: "process", value: String(Math.round(processValue(50))) },
        ],
        shot: "tooltip-connections-1440-light",
      },
    ];

    for (const item of cases) {
      await hoverPlot(page, item.panel, item.index, COUNT);
      const tooltip = await measureTooltip(page, item.panel);
      report.metrics[`tooltip-${item.panel}`] = tooltip;
      check(
        `tooltip-${item.panel}: 时间戳 ${formatStamp(TIMES[item.index])}`,
        tooltip !== null &&
          tooltip.panel === item.panel &&
          tooltip.index === item.index &&
          tooltip.heading === formatStamp(TIMES[item.index]) &&
          tooltip.time === TIMES[item.index],
        JSON.stringify(tooltip),
      );
      check(
        `tooltip-${item.panel}: 每行色块名称 + 正确读数`,
        tooltip !== null &&
          JSON.stringify(tooltip.rows.map((row) => [row.series, row.value])) ===
            JSON.stringify(item.rows.map((row) => [row.series, row.value])) &&
          tooltip.rows.every((row) => row.missing === false) &&
          tooltip.rows.every((row) => row.text.includes(row.value)),
        JSON.stringify(tooltip?.rows),
      );
      check(
        `tooltip-${item.panel}: 垂直虚线准线吸附最近时间点`,
        tooltip?.crosshair !== null &&
          tooltip.crosshair.index === item.index &&
          tooltip.crosshair.borderStyle === "dashed" &&
          approx(
            tooltip.crosshair.x,
            (item.index / (COUNT - 1)) * 100,
            0.01,
          ) &&
          approx(tooltip.crosshair.height, tooltip.crosshair.plotHeight, 1) &&
          approx(tooltip.crosshair.width, 1, 1.5),
        JSON.stringify(tooltip?.crosshair),
      );
      check(
        `tooltip-${item.panel}: 该点每条序列画实心圆`,
        tooltip !== null &&
          JSON.stringify(tooltip.dots.map((dot) => dot.series)) ===
            JSON.stringify(item.rows.map((row) => row.series)) &&
          tooltip.dots.every(
            (dot) => dot.index === item.index && Number.isFinite(dot.value),
          ),
        JSON.stringify(tooltip?.dots),
      );
      check(
        `tooltip-${item.panel}: 多面板各自独立（只开一张浮层）`,
        tooltip !== null && tooltip.count === 1 && tooltip.panel === item.panel,
        JSON.stringify({ count: tooltip?.count, panel: tooltip?.panel }),
      );
      assertTooltipInsideViewport(`tooltip-${item.panel}`, tooltip);
      await shotViewport(page, item.shot);
    }

    // 缺失点：CPU / 负载在 index 40 都是缺口，必须写 —，不能伪造 0。
    await hoverPlot(page, "cpu", 40, COUNT);
    const missing = await measureTooltip(page, "cpu");
    report.metrics["tooltip-missing"] = missing;
    check(
      "tooltip-missing: 缺口显示 —、不伪造 0、不画点",
      missing !== null &&
        missing.index === 40 &&
        missing.rows.length === 2 &&
        missing.rows.every((row) => row.missing === true && row.value === "—") &&
        missing.dots.length === 0 &&
        missing.crosshair?.index === 40,
      JSON.stringify(missing),
    );
    assertTooltipInsideViewport("tooltip-missing", missing);
    await shotViewport(page, "tooltip-missing-1440-light");

    // 移出绘图区隐藏。
    await page.mouse.move(1, 1);
    await page.waitForFunction(
      () => document.querySelector('[data-slot="resource-tooltip"]') === null,
      undefined,
      { timeout: 5_000 },
    );
    check("tooltip: 指针移出后隐藏", true);

    check(
      "tooltip: 无控制台 / 页面异常",
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 390 触摸：点击绘图区出现 tooltip，视口内不溢出                       */
/* ------------------------------------------------------------------ */

{
  const { context, page, consoleErrors } = await openDetail({
    scenario: "data",
    width: 390,
    height: 844,
    theme: "light",
    hasTouch: true,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const plot = page.locator('[data-slot="resource-plot"][data-panel="cpu"]');
    await plot.scrollIntoViewIfNeeded();
    const box = await plot.boundingBox();
    if (!box) throw new Error("390 cpu plot missing");
    const index = 143;
    await page.touchscreen.tap(
      box.x + (box.width * index) / (COUNT - 1),
      box.y + box.height * 0.5,
    );
    await page.waitForFunction(
      () => document.querySelector('[data-slot="resource-tooltip"]') !== null,
      undefined,
      { timeout: 10_000 },
    );
    await page.waitForTimeout(100);
    const tooltip = await measureTooltip(page, "cpu");
    report.metrics["touch-tooltip-390"] = tooltip;
    check(
      "touch-390: 轻点后仍显示 tooltip（抬手不立刻收起）",
      tooltip !== null &&
        tooltip.index === index &&
        tooltip.heading === formatStamp(TIMES[index]) &&
        tooltip.crosshair?.index === index &&
        tooltip.dots.length === 2,
      JSON.stringify(tooltip),
    );
    check(
      "touch-390: tooltip 宽 ≤ 视口、左右留 8px",
      tooltip !== null &&
        tooltip.rect.width <= 390 - 16 + 0.5 &&
        tooltip.rect.left >= 7.5 &&
        tooltip.rect.right <= 390 - 7.5,
      JSON.stringify(tooltip?.rect),
    );
    assertTooltipInsideViewport("touch-390", tooltip);
    const layout = (await measureDetail(page)).layout;
    check(
      "touch-390: 无横向溢出",
      overflowOk(layout, 390),
      JSON.stringify(layout),
    );
    check(
      "touch-390: 无控制台 / 页面异常",
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shotViewport(page, "touch-tooltip-390-light");
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 旧后端：metrics 端点 404 → 退回 24 小时、其它范围禁用并说明           */
/* ------------------------------------------------------------------ */

for (const view of PANEL_VIEWS) {
  const label = `range-legacy-${view.label}`;
  const { context, page, consoleErrors, rangeRequests } = await openDetail({
    scenario: "data",
    ...view,
    legacyMetrics: true,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const before = await measureDetail(page);
    check(
      `${label}: 初始 24 小时可用、选项全部可点`,
      before.activeRange === "24h" &&
        before.legacy === false &&
        before.chips.length === 5 &&
        before.chips.every((chip) => !chip.disabled),
      JSON.stringify({ active: before.activeRange, chips: before.chips }),
    );

    await page.locator('[data-slot="resource-ranges"] [data-range="6h"]').click();
    await page.waitForSelector('[data-slot="resource-range-legacy"]', {
      state: "visible",
      timeout: 15_000,
    });
    await page.mouse.move(0, 0);
    await page.waitForTimeout(250);
    const data = await measureDetail(page);
    report.metrics[label] = {
      activeRange: data.activeRange,
      range: data.range,
      legacy: data.legacy,
      legacyNote: data.legacyNote,
      rangeControl: data.rangeControl,
      chips: data.chips,
      layout: data.layout,
    };
    check(
      `${label}: 404 后退回 24 小时、只有 24 小时可用`,
      data.activeRange === "24h" &&
        data.legacy === true &&
        data.chips.find((chip) => chip.range === "24h")?.disabled === false &&
        data.chips
          .filter((chip) => chip.range !== "24h")
          .every((chip) => chip.disabled === true),
      JSON.stringify({ active: data.activeRange, legacy: data.legacy, chips: data.chips }),
    );
    check(
      `${label}: 说明升级后可用其它范围`,
      data.legacyNote === zh.publicStatus.detail.resourceRangeLegacy,
      data.legacyNote,
    );
    check(
      `${label}: 24 小时数据仍来自 metrics_24h，5 张面板不消失`,
      data.panels.length === 5 &&
        data.panels.every((panel) => panel.total === 288) &&
        data.error === null &&
        data.loading === false,
      JSON.stringify({
        panels: data.panels.length,
        totals: data.panels.map((panel) => panel.total),
        error: data.error,
      }),
    );
    check(
      `${label}: 只尝试过一次不可用的 6 小时请求`,
      JSON.stringify(rangeRequests) === JSON.stringify(["6h"]),
      JSON.stringify(rangeRequests),
    );
    assertRangeSegmented(label, data, {
      width: view.width,
      expectDisabled: true,
    });
    // 这次 404 是刻意模拟的旧后端：浏览器会把失败的 fetch 记成一条
    // resource load error，除它之外不允许有任何异常。
    const legacyErrors = consoleErrors.filter(
      (message) =>
        !/Failed to load resource: the server responded with a status of 404/.test(
          message,
        ),
    );
    check(
      `${label}: 除预期 404 外无控制台 / 页面异常`,
      legacyErrors.length === 0,
      legacyErrors.join(" | "),
    );
    await shotElement(
      page.locator('[data-slot="resource-ranges"]'),
      `${label}-control`,
    );
    await shotSection(card, `${label}-card`);
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 失败可重试：500 保留当前范围，错误态只在资源趋势卡内                  */
/* ------------------------------------------------------------------ */

{
  const failRanges = new Set(["6h"]);
  const { context, page, consoleErrors, rangeRequests } = await openDetail({
    scenario: "data",
    width: 1440,
    height: 1000,
    theme: "light",
    failRanges,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    await page.locator('[data-slot="resource-ranges"] [data-range="6h"]').click();
    await page.waitForSelector('[data-slot="resource-error"]', {
      state: "visible",
      timeout: 15_000,
    });
    const failed = await measureDetail(page);
    report.metrics["range-error-6h-1440-light"] = failed;
    check(
      "error: 500 保留 6 小时与选项，不整页切换",
      failed.activeRange === "6h" &&
        failed.error !== null &&
        failed.loading === false &&
        failed.chips.length === 5 &&
        failed.panels.length === 0,
      JSON.stringify({ active: failed.activeRange, error: failed.error, chips: failed.chips }),
    );
    check(
      "error: 显示可读错误 + 重试按钮",
      failed.error.includes("模拟趋势加载失败") &&
        (await page.locator('[data-slot="resource-error"] button').count()) === 1,
      JSON.stringify(failed.error),
    );
    await shotViewport(page, "range-error-6h-1440-light");

    failRanges.clear();
    await page.locator('[data-slot="resource-error"] button').click();
    await waitForResourceRange(page, "6h");
    await card.scrollIntoViewIfNeeded();
    const recovered = await measureDetail(page);
    report.metrics["range-retry-6h-1440-light"] = recovered;
    check(
      "error-retry: 重试成功后 72 点面板恢复",
      recovered.activeRange === "6h" &&
        recovered.error === null &&
        recovered.panels.length === 5 &&
        recovered.panels.every((panel) => panel.total === 72) &&
        rangeRequests.filter((item) => item === "6h").length === 2,
      JSON.stringify({
        active: recovered.activeRange,
        totals: recovered.panels.map((panel) => panel.total),
        requests: rangeRequests,
      }),
    );
    // 第一次 500 是刻意模拟的失败：只放行这一条 resource load error。
    const retryErrors = consoleErrors.filter(
      (message) =>
        !/Failed to load resource: the server responded with a status of 500/.test(
          message,
        ),
    );
    check(
      "error-retry: 除预期 500 外无控制台 / 页面异常",
      retryErrors.length === 0,
      retryErrors.join(" | "),
    );
    await shotSection(card, "range-retry-6h-card");
  } finally {
    await context.close();
  }
}

report.summary = {
  total: report.checks.length,
  passed: report.checks.filter((check) => check.ok).length,
  failed: report.errors.length,
  shots: report.shots.length,
};
writeFileSync(resolve(OUT, "report.json"), JSON.stringify(report, null, 2));

// Playwright 在部分沙箱里 browser.close() 会挂住；报告已落盘，最多等 2 秒。
await Promise.race([
  browser.close().catch(() => {}),
  new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000)),
]);

console.log(
  `checks: ${report.summary.passed}/${report.summary.total} passed, ${report.summary.failed} failed`,
);
console.log(`screenshots: ${report.shots.length} → ${OUT}`);
if (report.errors.length > 0) {
  for (const error of report.errors) console.error(`- ${error}`);
  process.exit(1);
}
// 静态服务器仍持有监听句柄；截图与 report.json 已写完，显式结束进程。
process.exit(0);
