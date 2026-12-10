// 公开状态页「资源趋势」验收：管理端两个开关 + 详情页 24h 资源趋势卡。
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
// - 详情页：四个 Tab（CPU / 内存 / 硬盘 / 连接）的数据映射、摘要、
//   双线图例、null 缺口断开、0 仍是有效读数、空数组空态与无假线；
// - 覆盖率分档（1440 / 390 × 亮 / 暗）：1 / 288 积累态不画坐标轴、
//   30 / 288 全是孤立点不连线、200 / 288 两段线 + 中间缺口、288 / 288
//   完整曲线、287 / 288 当前桶空缺但历史有值（当前 — + 最后值时间）；
// - 摘要三列基线对齐、面积渐变 0.12 → 0、主线 1.5px、端点实心圆、
//   只有水平虚线网格、时间轴 4 个时刻 + 现在、1440 图表 180–220px；
// - 切 tab 时资源卡 top / height、运行环境 / 费用 top / height 不变；footer 无大空洞；
// - 1440 row 2：运行环境与费用两卡 items-stretch 等高，top / bottom / height 相同；
//   390 单列两卡分处不同行，不要求跨行等高（仍无溢出、footer 贴底）；
// - 390 Tab 条铺满卡片宽度（中英双语）；计数轴整数；连接 process-only；
// - 全 null 空态隐藏三枚 summary 占位；
// - 1440：延迟趋势（右栏 row 1）→ 费用与流量（右栏 row 2，宽度同延迟约 916px，
//   58/42 两栏 + 分隔线），资源趋势整行（≈1352px）铺在两栏下方；
// - 390：可用率 → 延迟趋势 → 运行环境 → 费用与流量 → 资源趋势（资源始终最后；
//   运行环境在费用前是上一轮验收的原布局，本次保持不动）；
// - metrics_24h 为 null 时整张卡不渲染，费用卡回到右栏 row 2，布局与旧版一致；
// - 1440 / 390、亮 / 暗无横向溢出，费用卡首屏可见。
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

const NOW = Math.floor(Date.parse("2026-12-08T12:00:00Z") / 1_000);
const STEP = 300;
const COUNT = 288;
const START = Math.floor(NOW / STEP) * STEP - (COUNT - 1) * STEP;
const TIMES = Array.from({ length: COUNT }, (_, index) => START + index * STEP);
const GIB = 1024 ** 3;

const CPU_GAPS = new Set([40, 41, 42, 43, 44, 120, 121, 200, 201, 202, 203]);
const MEM_GAPS = new Set([55, 56, 57]);
const DISK_GAPS = new Set([80, 81, 82, 83, 84, 180]);
const CONN_GAPS = new Set([30, 31, 32, 90, 91, 220]);
const PROCESS_GAPS = new Set([30, 31, 32, 120, 220]);

function cpuValue(index) {
  if (CPU_GAPS.has(index)) return null;
  if (index === COUNT - 1) return 0;
  return 22 + Math.round(12 * Math.sin(index / 11) + 8 * Math.cos(index / 7));
}

function memUsed(index) {
  if (MEM_GAPS.has(index)) return null;
  if (index === COUNT - 1) return Math.round(4.1 * GIB);
  return Math.round(2.4 * GIB + 0.55 * GIB * Math.sin(index / 9));
}

function memTotal(index) {
  return index === 150 ? null : 8 * GIB;
}

function diskUsed(index) {
  if (DISK_GAPS.has(index)) return null;
  if (index === COUNT - 1) return 52 * GIB;
  return Math.round(38 * GIB + 6 * GIB * Math.sin(index / 13));
}

function diskTotal() {
  return 120 * GIB;
}

function connValue(index) {
  if (index === COUNT - 1) return 0;
  if (CONN_GAPS.has(index)) return null;
  return 110 + Math.round(18 * Math.sin(index / 6));
}

function processValue(index) {
  if (index === COUNT - 1) return 184;
  if (PROCESS_GAPS.has(index)) return null;
  return 168 + Math.round(15 * Math.cos(index / 8));
}

function arrayOf(fn) {
  return Array.from({ length: COUNT }, (_, index) => fn(index));
}

const DATA_METRICS = {
  step_secs: STEP,
  start: START,
  t: TIMES,
  cpu_percent: arrayOf(cpuValue),
  mem_used: arrayOf(memUsed),
  mem_total: arrayOf(memTotal),
  disk_used: arrayOf(diskUsed),
  disk_total: arrayOf(diskTotal),
  conn_count: arrayOf(connValue),
  process_count: arrayOf(processValue),
};

const PARTIAL_METRICS = {
  step_secs: STEP,
  start: START,
  t: TIMES,
  cpu_percent: arrayOf(cpuValue),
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
  mem_used: [],
  mem_total: [],
  disk_used: [],
  disk_total: [],
};

/** 连接全 null、进程有数据：主序列缺口不能把整个连接 tab 判成空态。 */
const PROCESS_ONLY_METRICS = {
  ...DATA_METRICS,
  conn_count: TIMES.map(() => null),
  process_count: arrayOf((index) => 120 + (index % 9)),
};

/** 连接 / 进程只有个位数：计数轴仍必须是整数刻度（不能 2.5 / 1.3）。 */
const LOW_COUNT_METRICS = {
  ...DATA_METRICS,
  conn_count: TIMES.map((_, index) => (index % 3) + 1),
  process_count: TIMES.map((_, index) => (index % 2) + 1),
};

/**
 * 覆盖率感知场景：同一个 288 桶窗口，只有 `validIndices` 里的桶有读数。
 *
 * CPU / 内存 / 硬盘 / 连接 / 进程都按同一组下标取数，切 Tab 后分档一致，
 * 便于验收卡片高度与布局，而不是让某个 Tab 意外落到另一档。
 */
function coverageFixture(validIndices) {
  const valid = new Set(validIndices);
  const maybe = (index, make) => (valid.has(index) ? make(index) : null);
  return {
    step_secs: STEP,
    start: START,
    t: TIMES,
    cpu_percent: TIMES.map((_, index) => maybe(index, (i) => 22 + (i % 7))),
    mem_used: TIMES.map((_, index) =>
      maybe(index, () => Math.round(4.1 * GIB)),
    ),
    mem_total: TIMES.map(() => 8 * GIB),
    disk_used: TIMES.map((_, index) => maybe(index, () => 52 * GIB)),
    disk_total: TIMES.map(() => 120 * GIB),
    conn_count: TIMES.map((_, index) => maybe(index, (i) => 110 + (i % 11))),
    process_count: TIMES.map((_, index) => maybe(index, (i) => 170 + (i % 13))),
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

/** 288 / 288：完整曲线。 */
const FULL_288_METRICS = coverageFixture(
  Array.from({ length: COUNT }, (_, index) => index),
);

/** 287 / 288：历史几乎完整，但最后一个桶空缺 → 当前为 —，最后值 23:50。 */
const CURRENT_EMPTY_METRICS = coverageFixture(
  Array.from({ length: COUNT - 1 }, (_, index) => index),
);

const SCENARIOS = {
  data: DATA_METRICS,
  partial: PARTIAL_METRICS,
  empty: EMPTY_METRICS,
  processOnly: PROCESS_ONLY_METRICS,
  lowCount: LOW_COUNT_METRICS,
  accumulating: ACCUMULATING_METRICS,
  sparse30: SPARSE_30_METRICS,
  sparse200: SPARSE_200_METRICS,
  full: FULL_288_METRICS,
  currentEmpty: CURRENT_EMPTY_METRICS,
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

/* ------------------------------------------------------------------ */
/* 独立统计（不拿被测 lib 的结果当预期）                                */
/* ------------------------------------------------------------------ */

function validValues(values) {
  return values.filter((value) => typeof value === "number" && Number.isFinite(value));
}

function expectedStats(values) {
  const valid = validValues(values);
  return {
    samples: valid.length,
    current: values.length > 0 ? (values[values.length - 1] ?? null) : null,
    average: valid.length > 0 ? valid.reduce((a, b) => a + b, 0) / valid.length : null,
    peak: valid.length > 0 ? Math.max(...valid) : null,
  };
}

function expectedSegments(values) {
  let segments = 0;
  let index = 0;
  while (index < values.length) {
    if (values[index] === null) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < values.length && values[end] !== null) end += 1;
    if (end - index >= 2) segments += 1;
    index = end;
  }
  return segments;
}

/** 最后一个有效读数（含下标与桶时间）；全 null 返回 null。 */
function lastValidOf(values) {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    if (typeof values[index] === "number" && Number.isFinite(values[index])) {
      return { value: values[index], index, time: TIMES[index] ?? null };
    }
  }
  return null;
}

/** 孤立点：左右都不是有效读数。 */
function isolatedCountOf(values) {
  let count = 0;
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] === null) continue;
    const before = index === 0 ? null : values[index - 1];
    const after = index === values.length - 1 ? null : values[index + 1];
    if (before === null && after === null) count += 1;
  }
  return count;
}

/** 与 `formatClockTime` 相同的 UTC+8 时钟标签（独立计算，不 import 被测代码）。 */
function utc8Clock(ts) {
  const date = new Date((ts + 8 * 3_600) * 1_000);
  return `${String(date.getUTCHours()).padStart(2, "0")}:${String(
    date.getUTCMinutes(),
  ).padStart(2, "0")}`;
}

function coverageOf(values) {
  const valid = values.filter(
    (value) => typeof value === "number" && Number.isFinite(value),
  );
  return {
    covered: valid.length,
    total: values.length,
    ratio: values.length > 0 ? valid.length / values.length : 0,
  };
}

function pairPercent(used, total) {
  if (used === null || total === null || total <= 0) return null;
  return Math.min(100, (used / total) * 100);
}

function expectedPercentSeries(used, total) {
  return used.map((value, index) => pairPercent(value, total[index]));
}

const EXPECTED = {
  cpu: expectedStats(DATA_METRICS.cpu_percent),
  cpuSegments: expectedSegments(DATA_METRICS.cpu_percent),
  memory: expectedStats(
    expectedPercentSeries(DATA_METRICS.mem_used, DATA_METRICS.mem_total),
  ),
  memorySegments: expectedSegments(
    expectedPercentSeries(DATA_METRICS.mem_used, DATA_METRICS.mem_total),
  ),
  disk: expectedStats(
    expectedPercentSeries(DATA_METRICS.disk_used, DATA_METRICS.disk_total),
  ),
  diskSegments: expectedSegments(
    expectedPercentSeries(DATA_METRICS.disk_used, DATA_METRICS.disk_total),
  ),
  conn: expectedStats(DATA_METRICS.conn_count),
  process: expectedStats(DATA_METRICS.process_count),
  connSegments: expectedSegments(DATA_METRICS.conn_count),
  processSegments: expectedSegments(DATA_METRICS.process_count),
  lastCpu: DATA_METRICS.cpu_percent[DATA_METRICS.cpu_percent.length - 1],
  lastMemory: pairPercent(
    DATA_METRICS.mem_used[DATA_METRICS.mem_used.length - 1],
    DATA_METRICS.mem_total[DATA_METRICS.mem_total.length - 1],
  ),
  lastDisk: pairPercent(
    DATA_METRICS.disk_used[DATA_METRICS.disk_used.length - 1],
    DATA_METRICS.disk_total[DATA_METRICS.disk_total.length - 1],
  ),
};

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

async function handleStatusApi(route, metrics) {
  const url = new URL(route.request().url());
  if (url.pathname === "/api/v1/public/status") {
    return json(route, publicStatusBody(SERVER));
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

async function openPage({ path, width, height, theme, routeHandler, locale = "zh-CN" }) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: theme,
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

function rectOf(selector) {
  return `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    const box = element.getBoundingClientRect();
    return {
      left: Number(box.left.toFixed(2)),
      right: Number(box.right.toFixed(2)),
      top: Number(box.top.toFixed(2)),
      bottom: Number(box.bottom.toFixed(2)),
      width: Number(box.width.toFixed(2)),
      height: Number(box.height.toFixed(2)),
    };
  })()`;
}

async function pageLayout(page) {
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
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
/* 详情页：资源趋势                                                    */
/* ------------------------------------------------------------------ */

async function openDetail({ scenario, width, height, theme, locale = "zh-CN" }) {
  const metrics = SCENARIOS[scenario];
  const { context, page, consoleErrors } = await openPage({
    path: `/status/${SERVER.id}`,
    width,
    height,
    theme,
    locale,
    routeHandler: (route) => handleStatusApi(route, metrics),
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
  return { context, page, consoleErrors };
}

async function measureDetail(page) {
  return page.evaluate(() => {
    const rect = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const box = element.getBoundingClientRect();
      return {
        left: Number(box.left.toFixed(2)),
        right: Number(box.right.toFixed(2)),
        top: Number(box.top.toFixed(2)),
        bottom: Number(box.bottom.toFixed(2)),
        width: Number(box.width.toFixed(2)),
        height: Number(box.height.toFixed(2)),
      };
    };
    const card = document.querySelector('[data-slot="detail-resource-trend"]');
    const tabs = [
      ...(card?.querySelectorAll('[data-slot="tabs-trigger"][data-tab]') ?? []),
    ].map((tab) => ({
      key: tab.getAttribute("data-tab"),
      label: tab.textContent?.trim() ?? "",
      active: tab.getAttribute("data-state") === "active",
    }));
    const panel = card?.querySelector('[data-slot="resource-panel"]');
    const plot = panel?.querySelector('[data-slot="resource-plot"]');
    const stats = {};
    const summaryAlign = [];
    for (const stat of panel?.querySelectorAll('[data-slot="resource-stat"]') ?? []) {
      const key = stat.getAttribute("data-stat");
      const value = stat.querySelector('[data-slot="resource-stat-value"]');
      const subline = stat.querySelector('[data-slot="resource-stat-subline"]');
      const label = stat.querySelector('[data-slot="resource-stat-label"]');
      stats[key] = {
        text: value?.textContent?.trim() ?? null,
        value: value?.getAttribute("data-value") ?? null,
        empty: value?.getAttribute("data-empty") ?? null,
        subline: subline?.textContent?.trim() ?? null,
        pair: subline?.textContent?.trim() ?? null,
      };
      const alignOf = (element) => {
        if (!element) return null;
        const box = element.getBoundingClientRect();
        return {
          top: Number(box.top.toFixed(2)),
          height: Number(box.height.toFixed(2)),
        };
      };
      summaryAlign.push({
        stat: key,
        label: alignOf(label),
        value: alignOf(value),
        subline: alignOf(subline),
      });
    }
    const lines = [
      ...(plot?.querySelectorAll('[data-slot="resource-line"]') ?? []),
    ].map((line) => {
      const d = line.getAttribute("d") ?? "";
      return {
        series: line.getAttribute("data-series"),
        points: line.getAttribute("data-points"),
        segments: line.getAttribute("data-segments"),
        strokeWidth: line.getAttribute("stroke-width"),
        moves: (d.match(/M/g) ?? []).length,
        d,
      };
    });
    const accumulating = panel?.querySelector('[data-slot="resource-accumulating"]');
    const accumulatingTrack = accumulating?.querySelector(
      '[data-slot="resource-accumulating-track"]',
    );
    const accumulatingBar = accumulating?.querySelector(
      '[data-slot="resource-accumulating-bar"]',
    );
    const trackBox = accumulatingTrack?.getBoundingClientRect() ?? null;
    const barBox = accumulatingBar?.getBoundingClientRect() ?? null;
    const plotRect = rect('[data-slot="resource-plot"]');
    const gradient = plot?.querySelector("linearGradient");
    const grid = [
      ...(plot?.querySelectorAll('[data-slot="resource-grid"]') ?? []),
    ].map((element) => ({
      orientation: element.getAttribute("data-orientation"),
      borderTopStyle: getComputedStyle(element).borderTopStyle,
    }));
    const legend = [
      ...(card?.querySelectorAll('[data-slot="resource-legend-item"]') ?? []),
    ].map((item) => ({
      series: item.getAttribute("data-series"),
      text: item.textContent?.trim() ?? "",
      value:
        item.querySelector('[data-slot="resource-legend-value"]')?.textContent?.trim() ??
        null,
    }));
    const xAxis = card?.querySelector('[data-slot="resource-xaxis"]');
    const xLabels = [...(xAxis?.children ?? [])].map((child) =>
      child.textContent?.trim(),
    );
    const tabList = card?.querySelector('[data-slot="tabs-list"]');
    const tabWidths = [
      ...(tabList?.querySelectorAll('[data-slot="tabs-trigger"]') ?? []),
    ].map((tab) => Number(tab.getBoundingClientRect().width.toFixed(2)));
    const billingTraffic = document.querySelector(
      '[data-slot="detail-billing"] [data-slot="detail-traffic"]',
    );
    const billingTrafficStyle = billingTraffic
      ? getComputedStyle(billingTraffic)
      : null;
    return {
      present: card !== null,
      title: card?.querySelector("h2")?.textContent?.trim() ?? null,
      range: card?.querySelector('[data-slot="resource-range"]')?.textContent?.trim() ?? null,
      tabs,
      activeTab: panel?.getAttribute("data-tab") ?? null,
      stats,
      summaryAlign,
      coverage: panel
        ? {
            tier: panel.getAttribute("data-tier"),
            covered: Number(panel.getAttribute("data-covered")),
            total: Number(panel.getAttribute("data-total")),
            ratio: Number(panel.getAttribute("data-ratio")),
            firstTime:
              panel.getAttribute("data-first-time") === null
                ? null
                : Number(panel.getAttribute("data-first-time")),
            lastTime:
              panel.getAttribute("data-last-time") === null
                ? null
                : Number(panel.getAttribute("data-last-time")),
          }
        : null,
      accumulating: accumulating
        ? {
            present: true,
            title:
              accumulating
                .querySelector('[data-slot="resource-accumulating-title"]')
                ?.textContent?.trim() ?? null,
            detail:
              accumulating
                .querySelector('[data-slot="resource-accumulating-detail"]')
                ?.textContent?.trim() ?? null,
            samples: accumulating.getAttribute("data-samples"),
            total: accumulating.getAttribute("data-total"),
            ariaNow: accumulatingTrack?.getAttribute("aria-valuenow") ?? null,
            ariaMax: accumulatingTrack?.getAttribute("aria-valuemax") ?? null,
            ariaLabel:
              accumulatingTrack?.getAttribute("aria-label") ?? null,
            trackWidth: trackBox
              ? Number(trackBox.width.toFixed(2))
              : null,
            barWidth: barBox ? Number(barBox.width.toFixed(2)) : null,
            barPercent:
              trackBox && barBox && trackBox.width > 0
                ? Number(((barBox.width / trackBox.width) * 100).toFixed(3))
                : null,
          }
        : null,
      plot: plot
        ? {
            present: true,
            tab: plot.getAttribute("data-tab"),
            points: plot.getAttribute("data-points"),
            segments: plot.getAttribute("data-segments"),
            seriesCount: plot.getAttribute("data-series-count"),
            tier: plot.getAttribute("data-tier"),
            rect: plotRect,
            grid,
            gridCount: grid.length,
            verticalGridCount:
              plot.querySelectorAll(
                '[data-slot="resource-grid"][data-orientation="vertical"]',
              ).length,
            areaStops: gradient
              ? [...gradient.querySelectorAll("stop")].map((stop) =>
                  stop.getAttribute("stop-opacity"),
                )
              : [],
            endDots: [
              ...(plot.querySelectorAll('[data-slot="resource-end-dot"]') ?? []),
            ].map((dot) => ({
              series: dot.getAttribute("data-series"),
              index: Number(dot.getAttribute("data-index")),
              backgroundColor: getComputedStyle(dot).backgroundColor,
            })),
            isolatedIndices: [
              ...(plot.querySelectorAll('[data-slot="resource-isolated"]') ?? []),
            ].map((dot) => Number(dot.getAttribute("data-index"))),
          }
        : null,
      lines,
      areas: plot?.querySelectorAll('[data-slot="resource-area"]').length ?? 0,
      isolated: plot?.querySelectorAll('[data-slot="resource-isolated"]').length ?? 0,
      empty: card?.querySelector('[data-slot="resource-empty"]')?.textContent?.trim() ?? null,
      legend,
      yTicks: [...(card?.querySelectorAll('[data-slot="resource-yaxis"] [data-tick]') ?? [])].map(
        (tick) => tick.getAttribute("data-tick"),
      ),
      xLabels,
      summaryCount:
        card?.querySelectorAll('[data-slot="resource-stat"]').length ?? 0,
      resourceSummary: rect('[data-slot="resource-summary"]'),
      meta: card?.querySelector('[data-slot="resource-meta"]') !== null,
      billingSections: {
        primary: rect('[data-slot="billing-primary"]'),
        traffic: rect('[data-slot="detail-traffic"]'),
        divider: billingTrafficStyle
          ? {
              borderLeftWidth: billingTrafficStyle.borderLeftWidth,
              borderTopWidth: billingTrafficStyle.borderTopWidth,
              gap: Number(
                (
                  (billingTraffic?.getBoundingClientRect().left ?? 0) -
                  (document
                    .querySelector('[data-slot="billing-primary"]')
                    ?.getBoundingClientRect().right ?? 0)
                ).toFixed(2),
              ),
            }
          : null,
      },
      tabBar: tabList
        ? {
            width: Number(tabList.getBoundingClientRect().width.toFixed(2)),
            clientWidth: tabList.clientWidth,
            scrollWidth: tabList.scrollWidth,
            tabWidths,
            tabTotal: Number(
              tabWidths.reduce((sum, width) => sum + width, 0).toFixed(2),
            ),
          }
        : null,
      runtimeFooter: rect('[data-slot="runtime-foot"]'),
      layout: {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        innerWidth: window.innerWidth,
        bodyScrollWidth: document.body.scrollWidth,
      },
      cards: {
        overview: rect('[data-slot="detail-overview"]'),
        latency: rect('[data-slot="detail-latency-trend"]'),
        resource: rect('[data-slot="detail-resource-trend"]'),
        runtime: rect('[data-slot="detail-runtime"]'),
        billing: rect('[data-slot="detail-billing"]'),
      },
    };
  });
}

async function selectTab(page, tab) {
  await page.click(`[data-slot="tabs-trigger"][data-tab="${tab}"]`);
  await page.waitForFunction(
    (key) =>
      document
        .querySelector('[data-slot="resource-panel"]')
        ?.getAttribute("data-tab") === key,
    tab,
    { timeout: 10_000 },
  );
  await page.waitForTimeout(140);
}

function assertPercentTab(run, tab, data, expected, segments) {
  check(
    `${run}: ${tab} Tab 激活且只有一条主折线`,
    data.activeTab === tab &&
      data.plot?.tab === tab &&
      data.plot?.seriesCount === "1" &&
      data.lines.length === 1,
    JSON.stringify({ active: data.activeTab, plot: data.plot, lines: data.lines }),
  );
  check(
    `${run}: ${tab} 采样点 / 分段映射`,
    data.plot?.points === String(expected.samples) &&
      data.plot?.segments === String(segments) &&
      data.lines[0]?.moves === segments,
    JSON.stringify({ plot: data.plot, line: data.lines[0]?.moves }),
  );
  check(
    `${run}: ${tab} 当前 / 均值 / 峰值`,
    data.stats.current?.value ===
      (expected.current === null ? null : String(Math.round(expected.current))) &&
      data.stats.average?.value ===
        (expected.average === null ? null : String(Math.round(expected.average))) &&
      data.stats.peak?.value ===
        (expected.peak === null ? null : String(Math.round(expected.peak))),
    JSON.stringify(data.stats),
  );
  check(
    `${run}: ${tab} 纵轴 0 / 50 / 100`,
    JSON.stringify(data.yTicks) === JSON.stringify(["100", "50", "0"]) ||
      JSON.stringify(data.yTicks) === JSON.stringify(["0", "50", "100"]),
    JSON.stringify(data.yTicks),
  );
  check(
    `${run}: ${tab} 时间轴 4 个时刻 + 现在`,
    data.xLabels.length === 5 &&
      data.xLabels.slice(0, 4).every((label) => /^\d{2}:\d{2}$/.test(label ?? "")) &&
      data.xLabels[4] === zh.publicStatus.detail.now,
    JSON.stringify(data.xLabels),
  );
}

const DETAIL_RUNS = [
  { width: 1440, height: 1000, theme: "light", label: "1440-light" },
  { width: 1440, height: 1000, theme: "dark", label: "1440-dark" },
  { width: 390, height: 844, theme: "light", label: "390-light" },
  { width: 390, height: 844, theme: "dark", label: "390-dark" },
];

for (const run of DETAIL_RUNS) {
  const { context, page, consoleErrors } = await openDetail({
    scenario: "data",
    width: run.width,
    height: run.height,
    theme: run.theme,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    // 先在真实首屏（scrollY = 0）量一次：费用卡是否无需滚动就能看到。
    const initial = await measureDetail(page);
    report.metrics[`data-${run.label}-initial`] = initial;
    await card.scrollIntoViewIfNeeded();
    const layout = await pageLayout(page);
    check(
      `${run.label}: 页面无横向溢出`,
      overflowOk(layout, run.width),
      JSON.stringify(layout),
    );

    const tabLayouts = [];
    // CPU
    const cpu = await measureDetail(page);
    tabLayouts.push({ tab: "cpu", cards: cpu.cards, footer: cpu.runtimeFooter });
    report.metrics[`data-${run.label}-cpu`] = cpu;
    check(
      `${run.label}: 资源趋势卡标题 / 固定 24h 范围`,
      cpu.present &&
        cpu.title === zh.publicStatus.detail.resourceTrend &&
        cpu.range === zh.publicStatus.detail.resourceRange,
      JSON.stringify({ title: cpu.title, range: cpu.range }),
    );
    check(
      `${run.label}: 四个 Tab 且默认 CPU`,
      JSON.stringify(cpu.tabs.map((tab) => tab.key)) ===
        JSON.stringify(["cpu", "memory", "disk", "conn"]) &&
        cpu.activeTab === "cpu",
      JSON.stringify(cpu.tabs),
    );
    assertPercentTab(
      `${run.label} CPU`,
      "cpu",
      cpu,
      EXPECTED.cpu,
      EXPECTED.cpuSegments,
    );
    check(
      `${run.label}: CPU 0 是有效读数，折线画在基线且不是空态`,
      cpu.stats.current?.value === "0" &&
        cpu.empty === null &&
        cpu.lines.length === 1 &&
        /96\.00/.test(cpu.lines[0]?.d ?? ""),
      JSON.stringify({
        current: cpu.stats.current,
        empty: cpu.empty,
        line: cpu.lines[0]?.d?.slice(-40),
      }),
    );
    await shot(page, `data-${run.label}-cpu-page`);
    await shotElement(card, `data-${run.label}-cpu-card`);

    // 内存
    await selectTab(page, "memory");
    const memory = await measureDetail(page);
    tabLayouts.push({ tab: "memory", cards: memory.cards, footer: memory.runtimeFooter });
    report.metrics[`data-${run.label}-memory`] = memory;
    assertPercentTab(
      `${run.label} 内存`,
      "memory",
      memory,
      EXPECTED.memory,
      EXPECTED.memorySegments,
    );
    check(
      `${run.label}: 内存当前桶显示 used/total`,
      memory.stats.current?.text === String(Math.round(EXPECTED.lastMemory)) &&
        typeof memory.stats.current?.pair === "string" &&
        memory.stats.current.pair.includes(" / "),
      JSON.stringify(memory.stats.current),
    );
    await shotElement(card, `data-${run.label}-memory-card`);
    await shot(page, `data-${run.label}-memory-page`);

    // 硬盘
    await selectTab(page, "disk");
    const disk = await measureDetail(page);
    tabLayouts.push({ tab: "disk", cards: disk.cards, footer: disk.runtimeFooter });
    report.metrics[`data-${run.label}-disk`] = disk;
    assertPercentTab(
      `${run.label} 硬盘`,
      "disk",
      disk,
      EXPECTED.disk,
      EXPECTED.diskSegments,
    );
    check(
      `${run.label}: 硬盘当前桶显示 used/total`,
      disk.stats.current?.text === String(Math.round(EXPECTED.lastDisk)) &&
        typeof disk.stats.current?.pair === "string" &&
        disk.stats.current.pair.includes(" / "),
      JSON.stringify(disk.stats.current),
    );
    await shotElement(card, `data-${run.label}-disk-card`);
    await shot(page, `data-${run.label}-disk-page`);

    // 连接
    await selectTab(page, "conn");
    const conn = await measureDetail(page);
    tabLayouts.push({ tab: "conn", cards: conn.cards, footer: conn.runtimeFooter });
    report.metrics[`data-${run.label}-conn`] = conn;
    check(
      `${run.label}: 连接 Tab 是双线（连接 + 进程）`,
      conn.activeTab === "conn" &&
        conn.plot?.seriesCount === "2" &&
        conn.lines.length === 2 &&
        conn.lines.some((line) => line.series === "conn") &&
        conn.lines.some((line) => line.series === "process"),
      JSON.stringify({ plot: conn.plot, lines: conn.lines.map((line) => line.series) }),
    );
    check(
      `${run.label}: 连接双线分段与图例`,
      conn.plot?.points ===
        String(EXPECTED.conn.samples + EXPECTED.process.samples) &&
        conn.plot?.segments ===
          String(EXPECTED.connSegments + EXPECTED.processSegments) &&
        conn.legend.length === 2 &&
        conn.legend[0]?.text.includes(zh.publicStatus.detail.resourceConn) &&
        conn.legend[1]?.text.includes(zh.publicStatus.detail.resourceProcess) &&
        conn.legend[0]?.value === "0" &&
        conn.legend[1]?.value === String(Math.round(EXPECTED.process.current)),
      JSON.stringify({ plot: conn.plot, legend: conn.legend }),
    );
    check(
      `${run.label}: 连接 0 是有效读数（图例写 0 而不是 —）`,
      conn.legend[0]?.value === "0" && conn.legend[0]?.text.includes("0"),
      JSON.stringify(conn.legend[0]),
    );
    await shotElement(card, `data-${run.label}-conn-card`);
    await shot(page, `data-${run.label}-conn-page`);

    // 切 tab 时资源卡高度稳定：运行环境与费用卡不能被拉高 / 缩短 / 上下跳。
    const base = tabLayouts[0];
    const near = (a, b) => Math.abs(a - b) <= 1;
    const stability = tabLayouts.map((item) => ({
      tab: item.tab,
      resourceTop: item.cards.resource.top,
      resourceHeight: item.cards.resource.height,
      runtimeTop: item.cards.runtime.top,
      runtimeHeight: item.cards.runtime.height,
      billingTop: item.cards.billing.top,
      billingHeight: item.cards.billing.height,
      footerGap:
        item.cards.runtime && item.footer
          ? Number((item.cards.runtime.bottom - item.footer.bottom).toFixed(2))
          : null,
    }));
    report.metrics[`data-${run.label}-stability`] = stability;
    check(
      `${run.label}: 资源卡 top / height 跨 tab 不变`,
      tabLayouts.every(
        (item) =>
          near(item.cards.resource.top, base.cards.resource.top) &&
          near(item.cards.resource.height, base.cards.resource.height),
      ),
      JSON.stringify(stability),
    );
    check(
      `${run.label}: 运行环境卡 top / height 跨 tab 不变`,
      tabLayouts.every(
        (item) =>
          near(item.cards.runtime.top, base.cards.runtime.top) &&
          near(item.cards.runtime.height, base.cards.runtime.height),
      ),
      JSON.stringify(stability),
    );
    check(
      `${run.label}: 费用卡 top / height 跨 tab 不变（不重排）`,
      tabLayouts.every(
        (item) =>
          near(item.cards.billing.top, base.cards.billing.top) &&
          near(item.cards.billing.height, base.cards.billing.height),
      ),
      JSON.stringify(stability),
    );
    check(
      `${run.label}: 运行环境 footer 不出现大空洞（只保留卡片内边距）`,
      tabLayouts.every((item) => {
        const gap = item.cards.runtime.bottom - item.footer.bottom;
        return gap >= 0 && gap <= (run.width === 390 ? 20 : 24);
      }),
      JSON.stringify(stability),
    );
    if (run.width === 390) {
      check(
        `${run.label}: 390 Tab 条铺满卡片宽度`,
        conn.tabBar !== null &&
          conn.tabBar.scrollWidth <= conn.tabBar.clientWidth + 1 &&
          conn.tabBar.tabTotal >= conn.tabBar.clientWidth - 10 &&
          conn.tabBar.tabWidths.every((width) => width >= 60),
        JSON.stringify(conn.tabBar),
      );
    }

    // 布局顺序
    const cards = conn.cards;
    if (run.width === 1440) {
      check(
        `${run.label}: 费用与流量回到右栏、延迟趋势正下方`,
        cards.billing.left >= cards.overview.right &&
          cards.billing.top >= cards.latency.bottom - 1 &&
          Math.abs(cards.billing.left - cards.latency.left) <= 1 &&
          Math.abs(cards.billing.right - cards.latency.right) <= 1,
        JSON.stringify(cards),
      );
      check(
        `${run.label}: 费用卡宽度与延迟卡一致（约 916px）`,
        Math.abs(cards.billing.width - cards.latency.width) <= 1 &&
          cards.billing.width >= 900 &&
          cards.billing.width <= 930,
        JSON.stringify({ billing: cards.billing, latency: cards.latency }),
      );
      check(
        `${run.label}: 费用卡首屏可见（无需滚动）`,
        initial.cards.billing !== null &&
          initial.cards.billing.top > 0 &&
          initial.cards.billing.top < run.height &&
          initial.cards.billing.bottom <= run.height,
        JSON.stringify({
          scrollY: 0,
          billing: initial.cards.billing,
          viewportHeight: run.height,
        }),
      );
      check(
        `${run.label}: 运行环境仍在左栏 row 2`,
        Math.abs(cards.runtime.left - cards.overview.left) <= 1 &&
          cards.runtime.top >= cards.overview.bottom - 1,
        JSON.stringify({ runtime: cards.runtime, overview: cards.overview }),
      );
      check(
        `${run.label}: 资源趋势整宽、铺在左右两栏下方`,
        Math.abs(cards.resource.left - cards.overview.left) <= 1 &&
          Math.abs(cards.resource.right - cards.billing.right) <= 1 &&
          cards.resource.width >= cards.billing.width + cards.overview.width &&
          cards.resource.top >=
            Math.max(cards.runtime.bottom, cards.billing.bottom) - 1,
        JSON.stringify(cards),
      );
      check(
        `${run.label}: 资源趋势宽度约 1352px（1440 容器内整宽）`,
        cards.resource.width >= 1340 && cards.resource.width <= 1440,
        `width=${cards.resource.width}`,
      );
      const sections = conn.billingSections;
      check(
        `${run.label}: 费用卡 58/42 两栏 + 分隔线不被挤`,
        sections.primary !== null &&
          sections.traffic !== null &&
          Math.abs(sections.primary.top - sections.traffic.top) <= 1 &&
          sections.primary.right <= sections.traffic.left + 1 &&
          sections.primary.left >= cards.billing.left + 19 &&
          sections.traffic.right <= cards.billing.right - 19 &&
          sections.primary.width / (sections.primary.width + sections.traffic.width) >= 0.5 &&
          sections.primary.width / (sections.primary.width + sections.traffic.width) <= 0.64 &&
          sections.divider?.borderLeftWidth === "1px",
        JSON.stringify(sections),
      );
      check(
        `${run.label}: 资源趋势摘要 / Tab 条按整宽铺开`,
        conn.resourceSummary !== null &&
          conn.tabBar !== null &&
          conn.resourceSummary.width >= cards.resource.width - 42 &&
          conn.resourceSummary.width <= cards.resource.width - 38 &&
          Math.abs(conn.tabBar.width - conn.resourceSummary.width) <= 1 &&
          conn.tabBar.scrollWidth <= conn.tabBar.clientWidth + 1,
        JSON.stringify({
          card: cards.resource.width,
          summary: conn.resourceSummary,
          tabBar: conn.tabBar,
        }),
      );
      check(
        `${run.label}: row 2 运行环境与费用两卡等高、底部对齐`,
        Math.abs(cards.runtime.top - cards.billing.top) <= 1 &&
          Math.abs(cards.runtime.bottom - cards.billing.bottom) <= 1 &&
          Math.abs(cards.runtime.height - cards.billing.height) <= 1,
        JSON.stringify({ runtime: cards.runtime, billing: cards.billing }),
      );
      check(
        `${run.label}: 费用卡不被资源趋势卡 stretch 拉高（资源趋势仍在 row 3）`,
        cards.billing.bottom <= cards.resource.top - 1 &&
          cards.billing.height < cards.resource.height,
        JSON.stringify({
          billing: cards.billing,
          resource: cards.resource,
          runtime: cards.runtime,
        }),
      );
    } else {
      check(
        `${run.label}: 390 单列顺序 可用率 → 延迟 → 运行环境 → 费用 → 资源趋势`,
        cards.latency.top >= cards.overview.bottom - 1 &&
          cards.runtime.top >= cards.latency.bottom - 1 &&
          cards.billing.top >= cards.runtime.bottom - 1 &&
          cards.resource.top >= cards.billing.bottom - 1,
        JSON.stringify(cards),
      );
      check(
        `${run.label}: 390 资源趋势最后一张且仍是整宽卡片`,
        cards.resource.left <= cards.overview.left + 1 &&
          cards.resource.right >= cards.overview.right - 1,
        JSON.stringify({ resource: cards.resource, overview: cards.overview }),
      );
    }

    check(
      `${run.label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
  } finally {
    await context.close();
  }
}

/* ------------------------------------------------------------------ */
/* 覆盖率分档：1/288、30/288、200/288、288/288、当前空但历史有值        */
/* ------------------------------------------------------------------ */

function firstValidOf(values) {
  for (let index = 0; index < values.length; index += 1) {
    if (typeof values[index] === "number" && Number.isFinite(values[index])) {
      return { value: values[index], index, time: TIMES[index] ?? null };
    }
  }
  return null;
}

function independentTier(ratio) {
  if (!Number.isFinite(ratio) || ratio < 0.1) return "accumulating";
  if (ratio <= 0.9) return "sparse";
  return "full";
}

function summaryAligned(data) {
  const groups = ["label", "value", "subline"];
  return groups.every((group) => {
    const boxes = data.summaryAlign
      .map((item) => item[group])
      .filter((box) => box !== null);
    if (boxes.length !== 3) return false;
    const top = boxes[0].top;
    return boxes.every((box) => Math.abs(box.top - top) <= 0.6);
  });
}

function assertCoverageRun(run, data) {
  const label = run.label;
  const values = SCENARIOS[run.scenario].cpu_percent;
  const stats = expectedStats(values);
  const coverage = coverageOf(values);
  const tier = independentTier(coverage.ratio);
  const last = lastValidOf(values);
  const first = firstValidOf(values);

  check(
    `${label}: 覆盖率档位 / 有效桶 / 总桶`,
    data.coverage !== null &&
      data.coverage.tier === tier &&
      data.coverage.covered === coverage.covered &&
      data.coverage.total === coverage.total &&
      Math.abs(data.coverage.ratio - coverage.ratio) < 1e-9,
    JSON.stringify({ data: data.coverage, expected: { ...coverage, tier } }),
  );
  check(
    `${label}: 首末有效时间`,
    data.coverage?.firstTime === (first?.time ?? null) &&
      data.coverage?.lastTime === (last?.time ?? null),
    JSON.stringify({
      data: { first: data.coverage?.firstTime, last: data.coverage?.lastTime },
      expected: { first: first?.time ?? null, last: last?.time ?? null },
    }),
  );
  check(
    `${label}: 当前 / 均值 / 峰值`,
    data.stats.current?.value ===
      (stats.current === null ? null : String(Math.round(stats.current))) &&
      data.stats.current?.empty ===
        (stats.current === null ? "true" : null) &&
      data.stats.average?.value ===
        (stats.average === null ? null : String(Math.round(stats.average))) &&
      data.stats.peak?.value ===
        (stats.peak === null ? null : String(Math.round(stats.peak))) &&
      data.summaryCount === 3,
    JSON.stringify(data.stats),
  );
  check(
    `${label}: 摘要三列标签 / 数值 / 副行基线对齐`,
    summaryAligned(data),
    JSON.stringify(data.summaryAlign),
  );
  check(`${label}: 不是空态`, data.empty === null, data.empty);

  if (tier === "accumulating") {
    const start = first?.time == null ? "—" : utc8Clock(first.time);
    const detail = zh.publicStatus.detail.resourceAccumulatingSince
      .replace("{start}", start)
      .replace("{samples}", String(coverage.covered))
      .replace("{total}", String(coverage.total));
    check(
      `${label}: 积累状态标题与首末采样文案`,
      data.accumulating?.present === true &&
        data.accumulating.title === zh.publicStatus.detail.resourceAccumulating &&
        data.accumulating.detail === detail,
      JSON.stringify({ accumulating: data.accumulating, detail }),
    );
    check(
      `${label}: 积累状态不画大图 / 坐标轴 / 长直线`,
      data.plot === null &&
        data.lines.length === 0 &&
        data.areas === 0 &&
        data.isolated === 0 &&
        data.yTicks.length === 0 &&
        data.xLabels.length === 0,
      JSON.stringify({
        plot: data.plot,
        lines: data.lines.length,
        yTicks: data.yTicks,
        xLabels: data.xLabels,
      }),
    );
    check(
      `${label}: 细进度条读数 = 有效桶 / 总桶`,
      data.accumulating?.ariaNow === String(coverage.covered) &&
        data.accumulating?.ariaMax === String(coverage.total) &&
        data.accumulating?.samples === String(coverage.covered) &&
        data.accumulating?.total === String(coverage.total) &&
        Number(data.accumulating?.barPercent) > 0 &&
        Number(data.accumulating?.barPercent) < 10,
      JSON.stringify(data.accumulating),
    );
    if (stats.current === null && last !== null) {
      const expectedLast = zh.publicStatus.detail.resourceLastPercent
        .replace("{value}", String(Math.round(last.value)))
        .replace("{time}", utc8Clock(last.time));
      check(
        `${label}: 当前为空时显示最后有效值 + 采样时间`,
        data.stats.current?.text === "—" &&
          data.stats.current?.subline === expectedLast,
        JSON.stringify({ current: data.stats.current, expectedLast }),
      );
    }
    return;
  }

  // 10% 以上：必须画图。
  const segments = expectedSegments(values);
  const isolated = isolatedCountOf(values);
  check(
    `${label}: 稀疏 / 完整档画图，分档正确`,
    data.plot !== null &&
      data.plot.tier === tier &&
      data.plot.points === String(stats.samples) &&
      data.plot.segments === String(segments) &&
      data.lines.length === (segments > 0 ? 1 : 0) &&
      data.isolated === isolated &&
      data.areas === (segments > 0 ? 1 : 0),
    JSON.stringify({
      plot: data.plot,
      lines: data.lines.length,
      isolated: data.isolated,
      expected: { samples: stats.samples, segments, isolated },
    }),
  );
  check(
    `${label}: 连续 ≥2 点才连线，孤立点只画点`,
    segments === 0
      ? data.lines.length === 0 && data.isolated === stats.samples
      : data.lines[0]?.moves === segments &&
        data.lines[0]?.strokeWidth === "1.5" &&
        data.isolated === isolated,
    JSON.stringify({
      segments,
      line: data.lines[0]?.moves,
      strokeWidth: data.lines[0]?.strokeWidth,
      isolated: data.isolated,
    }),
  );
  if (last !== null) {
    // 最后一点如果本身是孤立点，已有实心圆点，不再叠一个端点圆。
    const lastIsIsolated = data.plot?.isolatedIndices.includes(last.index) ?? false;
    check(
      `${label}: 端点实心圆落在最后有效点`,
      lastIsIsolated
        ? data.plot?.endDots.length === 0 &&
            data.plot.isolatedIndices.includes(last.index)
        : data.plot?.endDots.length === 1 &&
            data.plot.endDots[0]?.index === last.index &&
            data.plot.endDots[0]?.backgroundColor !== "rgba(0, 0, 0, 0)",
      JSON.stringify({ endDots: data.plot?.endDots, last, lastIsIsolated }),
    );
  }
  check(
    `${label}: 面积渐变 0.12 → 0、主线 1.5px`,
    JSON.stringify(data.plot?.areaStops) === JSON.stringify(["0.12", "0"]) &&
      data.lines.every((line) => line.strokeWidth === "1.5"),
    JSON.stringify({ stops: data.plot?.areaStops, lines: data.lines }),
  );
  check(
    `${label}: 只有水平虚线网格`,
    data.plot?.gridCount === 2 &&
      data.plot.grid.every(
        (grid) =>
          grid.orientation === "horizontal" && grid.borderTopStyle === "dashed",
      ) &&
      data.plot.verticalGridCount === 0,
    JSON.stringify(data.plot?.grid),
  );
  check(
    `${label}: 时间轴 4 个时刻 + 现在`,
    data.xLabels.length === 5 &&
      data.xLabels.slice(0, 4).every((text) => /^\d{2}:\d{2}$/.test(text ?? "")) &&
      data.xLabels[4] === zh.publicStatus.detail.now,
    JSON.stringify(data.xLabels),
  );
  check(
    `${label}: 图表高度符合 1440 180–220 / 390 紧凑`,
    data.plot?.rect !== null &&
      data.plot.rect !== undefined &&
      (run.width === 1440
        ? data.plot.rect.height >= 180 && data.plot.rect.height <= 220
        : data.plot.rect.height > 0 && data.plot.rect.height <= 150),
    JSON.stringify(data.plot?.rect),
  );
  check(
    `${label}: 无横向溢出`,
    overflowOk(data.layout, run.width),
    JSON.stringify(data.layout),
  );
}

const COVERAGE_STATES = [
  { scenario: "accumulating", label: "accumulating-1of288" },
  { scenario: "sparse30", label: "sparse-30of288" },
  { scenario: "sparse200", label: "sparse-200of288" },
  { scenario: "full", label: "full-288of288" },
  { scenario: "currentEmpty", label: "current-empty-287of288" },
];
const COVERAGE_VIEWS = [
  { width: 1440, height: 1000, theme: "light", label: "1440-light" },
  { width: 1440, height: 1000, theme: "dark", label: "1440-dark" },
  { width: 390, height: 844, theme: "light", label: "390-light" },
  { width: 390, height: 844, theme: "dark", label: "390-dark" },
];

for (const state of COVERAGE_STATES) {
  for (const view of COVERAGE_VIEWS) {
    const label = `coverage-${state.label}-${view.label}`;
    const { context, page, consoleErrors } = await openDetail({
      scenario: state.scenario,
      width: view.width,
      height: view.height,
      theme: view.theme,
    });
    try {
      const card = page.locator('[data-slot="detail-resource-trend"]');
      await card.scrollIntoViewIfNeeded();
      const data = await measureDetail(page);
      report.metrics[label] = data;
      assertCoverageRun({ ...view, ...state, label }, data);
      check(
        `${label}: 无控制台 / 页面异常`,
        consoleErrors.length === 0,
        consoleErrors.join(" | "),
      );
      await shotElement(card, `${label}-card`);
      await shot(page, `${label}-page`);
    } finally {
      await context.close();
    }
  }
}

/* 英文积累态：更长的文案也不能截断采样数 / 撑出横向溢出。 */
{
  const { context, page, consoleErrors } = await openDetail({
    scenario: "accumulating",
    width: 390,
    height: 844,
    theme: "dark",
    locale: "en",
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const data = await measureDetail(page);
    report.metrics["coverage-accumulating-1of288-390-dark-en"] = data;
    const start = utc8Clock(TIMES[0]);
    const detail = en.publicStatus.detail.resourceAccumulatingSince
      .replace("{start}", start)
      .replace("{samples}", "1")
      .replace("{total}", String(COUNT));
    check(
      "coverage-accumulating-390-dark-en: 英文积累标题 / 采样文案",
      data.accumulating?.title === en.publicStatus.detail.resourceAccumulating &&
        data.accumulating.detail === detail &&
        data.accumulating.ariaNow === "1" &&
        data.accumulating.ariaMax === String(COUNT),
      JSON.stringify({ accumulating: data.accumulating, detail }),
    );
    check(
      "coverage-accumulating-390-dark-en: 无横向溢出",
      overflowOk(data.layout, 390),
      JSON.stringify(data.layout),
    );
    check(
      "coverage-accumulating-390-dark-en: 无控制台 / 页面异常",
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shotElement(card, "coverage-accumulating-1of288-390-dark-en-card");
    await shot(page, "coverage-accumulating-1of288-390-dark-en-page");
  } finally {
    await context.close();
  }
}

/* 部分 null：内存全空、硬盘部分缺口、没有连接数组 → 只有 3 个 Tab。 */
for (const run of [
  { width: 1440, height: 1000, theme: "light", label: "partial-1440-light" },
  { width: 390, height: 844, theme: "dark", label: "partial-390-dark" },
]) {
  const { context, page, consoleErrors } = await openDetail({
    scenario: "partial",
    width: run.width,
    height: run.height,
    theme: run.theme,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const cpu = await measureDetail(page);
    report.metrics[`partial-${run.label}-cpu`] = cpu;
    check(
      `${run.label}: 没有连接数组时只有 3 个 Tab`,
      JSON.stringify(cpu.tabs.map((tab) => tab.key)) ===
        JSON.stringify(["cpu", "memory", "disk"]),
      JSON.stringify(cpu.tabs),
    );
    check(
      `${run.label}: CPU 仍有缺口与 0`,
      cpu.plot?.points === String(EXPECTED.cpu.samples) &&
        cpu.stats.current?.value === "0",
      JSON.stringify({ plot: cpu.plot, current: cpu.stats.current }),
    );

    await selectTab(page, "memory");
    const memory = await measureDetail(page);
    report.metrics[`partial-${run.label}-memory`] = memory;
    check(
      `${run.label}: 内存全 null 显示空态且没有折线 / 面积`,
      memory.empty === zh.publicStatus.detail.resourceEmpty &&
        memory.lines.length === 0 &&
        memory.areas === 0,
      JSON.stringify({ empty: memory.empty, lines: memory.lines.length, areas: memory.areas }),
    );
    check(
      `${run.label}: 全 null 空态隐藏三枚 summary 占位`,
      memory.summaryCount === 0 && Object.keys(memory.stats).length === 0,
      JSON.stringify({ summaryCount: memory.summaryCount, stats: memory.stats }),
    );
    await shotElement(card, `${run.label}-memory-empty`);

    await selectTab(page, "disk");
    const disk = await measureDetail(page);
    report.metrics[`partial-${run.label}-disk`] = disk;
    check(
      `${run.label}: 硬盘部分缺口仍按有效段断开`,
      disk.plot?.points === String(EXPECTED.disk.samples) &&
        disk.lines[0]?.moves === EXPECTED.diskSegments,
      JSON.stringify({ plot: disk.plot, line: disk.lines[0]?.moves }),
    );

    const layout = await pageLayout(page);
    check(
      `${run.label}: 无横向溢出`,
      overflowOk(layout, run.width),
      JSON.stringify(layout),
    );
    check(
      `${run.label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shot(page, `${run.label}-page`);
  } finally {
    await context.close();
  }
}

/* 空数组：Tab 仍在，但每个 Tab 都是空态，不画假线。 */
for (const run of [
  { width: 1440, height: 1000, theme: "dark", label: "empty-1440-dark" },
  { width: 390, height: 844, theme: "light", label: "empty-390-light" },
]) {
  const { context, page, consoleErrors } = await openDetail({
    scenario: "empty",
    width: run.width,
    height: run.height,
    theme: run.theme,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    const cpu = await measureDetail(page);
    report.metrics[`empty-${run.label}-cpu`] = cpu;
    check(
      `${run.label}: 空数组仍渲染卡片 + 3 个 Tab`,
      cpu.present &&
        JSON.stringify(cpu.tabs.map((tab) => tab.key)) ===
          JSON.stringify(["cpu", "memory", "disk"]),
      JSON.stringify(cpu.tabs),
    );
    check(
      `${run.label}: 空数组空态，不画折线 / 面积 / 时间轴`,
      cpu.empty === zh.publicStatus.detail.resourceEmpty &&
        cpu.lines.length === 0 &&
        cpu.areas === 0 &&
        cpu.xLabels.length === 0,
      JSON.stringify({ empty: cpu.empty, lines: cpu.lines.length, x: cpu.xLabels }),
    );
    check(
      `${run.label}: 空数组空态隐藏三枚 summary 占位`,
      cpu.summaryCount === 0 && Object.keys(cpu.stats).length === 0,
      JSON.stringify({ summaryCount: cpu.summaryCount, stats: cpu.stats }),
    );
    check(
      `${run.label}: 无横向溢出`,
      overflowOk(cpu.layout, run.width),
      JSON.stringify(cpu.layout),
    );
    check(
      `${run.label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shot(page, `${run.label}-page`);
  } finally {
    await context.close();
  }
}

/* metrics_24h 为 null：整张卡不渲染，页面保持现状。 */
for (const run of [
  { width: 1440, height: 1000, theme: "light", label: "none-1440-light" },
  { width: 1440, height: 1000, theme: "dark", label: "none-1440-dark" },
  { width: 390, height: 844, theme: "light", label: "none-390-light" },
  { width: 390, height: 844, theme: "dark", label: "none-390-dark" },
]) {
  const { context, page, consoleErrors } = await openDetail({
    scenario: "none",
    width: run.width,
    height: run.height,
    theme: run.theme,
  });
  try {
    const data = await measureDetail(page);
    report.metrics[`none-${run.label}`] = data;
    check(
      `${run.label}: metrics_24h 为 null 时整张资源趋势卡不渲染`,
      data.present === false &&
        data.cards.resource === null &&
        (await page.locator('[data-slot="detail-resource-trend"]').count()) === 0,
      JSON.stringify({ present: data.present, resource: data.cards.resource }),
    );
    if (run.width === 1440) {
      const { overview, latency, runtime, billing } = data.cards;
      check(
        `${run.label}: 无资源趋势卡时费用卡仍在右栏、延迟趋势下方`,
        billing !== null &&
          latency !== null &&
          overview !== null &&
          billing.left >= overview.right &&
          billing.top >= latency.bottom - 1 &&
          Math.abs(billing.left - latency.left) <= 1 &&
          Math.abs(billing.right - latency.right) <= 1,
        JSON.stringify({ overview, latency, billing }),
      );
      check(
        `${run.label}: 无资源趋势卡时运行环境与费用仍同排等高（旧布局不回退）`,
        runtime !== null &&
          billing !== null &&
          Math.abs(runtime.top - billing.top) <= 1 &&
          Math.abs(runtime.height - billing.height) <= 1,
        JSON.stringify({ runtime, billing }),
      );
    } else {
      const { overview, latency, runtime, billing } = data.cards;
      check(
        `${run.label}: 无资源趋势卡时 390 顺序 可用率 → 延迟 → 运行环境 → 费用`,
        overview !== null &&
          latency !== null &&
          runtime !== null &&
          billing !== null &&
          latency.top >= overview.bottom - 1 &&
          runtime.top >= latency.bottom - 1 &&
          billing.top >= runtime.bottom - 1,
        JSON.stringify({ overview, latency, runtime, billing }),
      );
    }
    check(
      `${run.label}: 无横向溢出`,
      overflowOk(data.layout, run.width),
      JSON.stringify(data.layout),
    );
    check(
      `${run.label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
    await shot(page, `${run.label}-page`);
  } finally {
    await context.close();
  }
}

/* 390 英文：更长的 tab 文案也必须铺满且不横向溢出。 */
{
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
    await selectTab(page, "conn");
    const conn = await measureDetail(page);
    report.metrics["data-390-light-en-conn"] = conn;
    check(
      "data-390-light-en: 英文 Tab 条铺满且无横向溢出",
      conn.tabBar !== null &&
        conn.tabBar.scrollWidth <= conn.tabBar.clientWidth + 1 &&
        conn.tabBar.tabTotal >= conn.tabBar.clientWidth - 10,
      JSON.stringify(conn.tabBar),
    );
    check(
      "data-390-light-en: 页面无横向溢出",
      overflowOk(conn.layout, 390),
      JSON.stringify(conn.layout),
    );
    await shotElement(card, "data-390-light-en-conn-card");
    check(
      "data-390-light-en: 无控制台 / 页面异常",
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
  } finally {
    await context.close();
  }
}

/* 连接主序列全 null、进程有数据：不能整 tab 空态，进程线要画出来。 */
for (const run of [
  { width: 1440, height: 1000, theme: "dark", label: "process-only-1440-dark" },
  { width: 390, height: 844, theme: "light", label: "process-only-390-light" },
]) {
  const { context, page, consoleErrors } = await openDetail({
    scenario: "processOnly",
    width: run.width,
    height: run.height,
    theme: run.theme,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    await selectTab(page, "conn");
    const conn = await measureDetail(page);
    report.metrics[`${run.label}-conn`] = conn;
    check(
      `${run.label}: 连接全 null 时仍画进程线，不进入空态`,
      conn.empty === null &&
        conn.plot?.seriesCount === "2" &&
        conn.lines.some(
          (line) => line.series === "process" && Number(line.segments) > 0,
        ) &&
        !conn.lines.some((line) => line.series === "conn"),
      JSON.stringify({ empty: conn.empty, lines: conn.lines.map((line) => line.series) }),
    );
    check(
      `${run.label}: 图例连接为 —、进程有值`,
      conn.legend.length === 2 &&
        conn.legend[0]?.value === "—" &&
        conn.legend[1]?.value !== "—",
      JSON.stringify(conn.legend),
    );
    await shotElement(card, `${run.label}-conn-card`);
    check(
      `${run.label}: 无横向溢出`,
      overflowOk(conn.layout, run.width),
      JSON.stringify(conn.layout),
    );
    check(
      `${run.label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
  } finally {
    await context.close();
  }
}

/* 连接 / 进程只有个位数：计数轴必须整数，步长 ≥1。 */
for (const run of [
  { width: 1440, height: 1000, theme: "light", label: "low-count-1440-light" },
  { width: 390, height: 844, theme: "dark", label: "low-count-390-dark" },
]) {
  const { context, page, consoleErrors } = await openDetail({
    scenario: "lowCount",
    width: run.width,
    height: run.height,
    theme: run.theme,
  });
  try {
    const card = page.locator('[data-slot="detail-resource-trend"]');
    await card.scrollIntoViewIfNeeded();
    await selectTab(page, "conn");
    const conn = await measureDetail(page);
    report.metrics[`${run.label}-conn`] = conn;
    const ticks = conn.yTicks.map(Number);
    const ascending = [...ticks].sort((a, b) => a - b);
    check(
      `${run.label}: 连接计数轴全是整数且步长 ≥1`,
      ticks.length === 3 &&
        ticks.every((tick) => Number.isInteger(tick)) &&
        ascending[1] >= 1 &&
        ascending[2] > ascending[1],
      JSON.stringify(conn.yTicks),
    );
    check(
      `${run.label}: 计数轴刻度不出现 2.5 / 1.3 这类小数`,
      ticks.every((tick) => !String(tick).includes(".")),
      JSON.stringify(conn.yTicks),
    );
    await shotElement(card, `${run.label}-conn-card`);
    check(
      `${run.label}: 无横向溢出`,
      overflowOk(conn.layout, run.width),
      JSON.stringify(conn.layout),
    );
    check(
      `${run.label}: 无控制台 / 页面异常`,
      consoleErrors.length === 0,
      consoleErrors.join(" | "),
    );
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
