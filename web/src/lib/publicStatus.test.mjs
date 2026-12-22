import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import en from "../i18n/en.ts";
import zh from "../i18n/zh-CN.ts";
import {
  availabilityConclusion,
  availabilityFill,
  availabilityPercent,
  availabilityPercentText,
  availabilitySegmentPercentText,
  availabilityTone,
  averageUptime24h,
  billingCycleKey,
  billingCycleText,
  busiestServer,
  cpuPercent,
  cpuTone,
  expiryDays,
  expiryLabel,
  formatPrice,
  formatPriceCents,
  normalizeCurrency,
  onlineRateByDirection,
  publicBilling,
  statusHeadline,
  statusHeadlineCounts,
  statusHeadlineKey,
  statusLowAvailabilityKey,
  statusVerdict,
  totalOnlineRate,
  DEFAULT_STATUS_VIEW,
  EXPIRY_SOON_DAYS,
  expiryColumn,
  filterPublicServers,
  hasSamples,
  isPublicStatusPath,
  isStatusStale,
  lowestAvailabilityBucket,
  renewalColumn,
  renewalPeriodText,
  summarizeAvailability,
  publicStatusServerId,
  loadStatusView,
  matchesGroupFilter,
  matchesServerQuery,
  matchesStatusFilter,
  nextPublicStatusVisible,
  parseStatusView,
  persistStatusView,
  PUBLIC_STATUS_PAGE_SIZE,
  PUBLIC_STATUS_POLL_MS,
  publicServerCounts,
  publicStatusPhase,
  reportedLatency,
  resourcePercent,
  serverOsLine,
  serverPlatformLine,
  serverSpecLine,
  serverState,
  STATUS_STALE_SECONDS,
  STATUS_VIEW_STORAGE_KEY,
  statusGroupTabs,
  statusLabelKey,
  UNGROUPED_GROUP_KEY,
  uptimeLabelKey,
  uptimeParts,
} from "./publicStatus.ts";

function read(relative) {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

test("serverState distinguishes offline, abnormal and online", () => {
  assert.equal(serverState({ online: false, xray_running: false }), "offline");
  assert.equal(serverState({ online: false, xray_running: null }), "offline");
  assert.equal(serverState({ online: true, xray_running: false }), "abnormal");
  assert.equal(serverState({ online: true, xray_running: true }), "online");
  // 在线但没有 Xray 上报：不能断言异常，按在线处理。
  assert.equal(serverState({ online: true, xray_running: null }), "online");
});

test("statusLabelKey maps every state to its translated label", () => {
  assert.equal(statusLabelKey("online"), "publicStatus.server.online");
  assert.equal(statusLabelKey("offline"), "publicStatus.server.offline");
  assert.equal(statusLabelKey("abnormal"), "publicStatus.server.abnormal");
});

test("serverSpecLine joins os, virt and arch, skipping missing parts", () => {
  assert.equal(
    serverSpecLine({
      os_name: "Debian GNU/Linux",
      os_version: "12",
      virt: "kvm",
      arch: "x86_64",
    }),
    "Debian GNU/Linux 12 · kvm · x86_64",
    "参考卡的信息层次：OS · 虚拟化 · 架构",
  );
  assert.equal(
    serverSpecLine({
      os_name: "Debian GNU/Linux",
      os_version: "12",
      virt: null,
      arch: "x86_64",
    }),
    "Debian GNU/Linux 12 · x86_64",
    "缺虚拟化时跳过，不留空段",
  );
  assert.equal(
    serverSpecLine({
      os_name: null,
      os_version: null,
      virt: "vmware",
      arch: "aarch64",
    }),
    "vmware · aarch64",
    "缺 OS 时仍显示虚拟化与架构",
  );
  assert.equal(
    serverSpecLine({
      os_name: "Alpine Linux",
      os_version: null,
      virt: "none",
      arch: null,
    }),
    "Alpine Linux",
    "virt = none（裸机）不显示；版本缺失不留空洞",
  );
  assert.equal(
    serverSpecLine({
      os_name: " ",
      os_version: "",
      virt: null,
      arch: "  ",
    }),
    null,
    "全缺必须返回 null，卡片据此不渲染整行",
  );
});

test("serverOsLine and serverPlatformLine split the environment column in two", () => {
  // 列表的「环境」列第一行发行版、第二行 `虚拟化 · 架构`，缺项不留空段。
  assert.equal(
    serverOsLine({
      os_name: "Debian GNU/Linux",
      os_version: "12",
    }),
    "Debian GNU/Linux 12",
  );
  assert.equal(
    serverPlatformLine({ virt: "kvm", arch: "x86_64" }),
    "kvm · x86_64",
  );
  // 只有名称 / 只有版本 / 都没有。
  assert.equal(serverOsLine({ os_name: "Alpine Linux", os_version: null }), "Alpine Linux");
  assert.equal(serverOsLine({ os_name: null, os_version: "12" }), "12");
  assert.equal(serverOsLine({ os_name: "  ", os_version: null }), null);
  // 虚拟化缺失只剩架构；`virt = none`（裸机）不占位。
  assert.equal(serverPlatformLine({ virt: null, arch: "x86_64" }), "x86_64");
  assert.equal(serverPlatformLine({ virt: "none", arch: "aarch64" }), "aarch64");
  assert.equal(serverPlatformLine({ virt: "kvm", arch: "" }), "kvm");
  // 全缺返回 null，由调用方显示 `—`；绝不返回空串或 " · "。
  assert.equal(serverPlatformLine({ virt: "  ", arch: "" }), null);
  assert.equal(serverPlatformLine({ virt: null, arch: null }), null);
  // 与卡片副行同源：合并后仍是一行 `OS · 虚拟化 · 架构`。
  assert.equal(
    serverSpecLine({
      os_name: "Debian GNU/Linux",
      os_version: "12",
      virt: "kvm",
      arch: "x86_64",
    }),
    [serverOsLine({ os_name: "Debian GNU/Linux", os_version: "12" }), serverPlatformLine({ virt: "kvm", arch: "x86_64" })].join(" · "),
  );
});

test("availabilityTone keeps missing samples grey and bands the rest", () => {
  assert.equal(availabilityTone(null), "unknown");
  assert.equal(availabilityTone(undefined), "unknown");
  assert.equal(availabilityTone(Number.NaN), "unknown");
  assert.equal(availabilityTone(1), "ok");
  assert.equal(availabilityTone(0.99), "ok");
  // 三档边界：95 / 90。98.96% 只是轻微异常，保持正常前景色而不是 amber；
  // 94% 是 warning，89% 才是 destructive。
  assert.equal(availabilityTone(0.9896), "ok");
  assert.equal(availabilityTone(0.96), "ok");
  assert.equal(availabilityTone(0.95), "ok");
  assert.equal(availabilityTone(0.9499), "warn");
  assert.equal(availabilityTone(0.94), "warn");
  assert.equal(availabilityTone(0.9), "warn");
  assert.equal(availabilityTone(0.8999), "down");
  assert.equal(availabilityTone(0.89), "down");
  assert.equal(availabilityTone(0.71), "down");
  assert.equal(availabilityTone(0.5), "down");
  assert.equal(availabilityTone(0.49), "down");
  assert.equal(availabilityTone(0), "down");
});

test("availabilityFill is the clamped percentage, same source as the tone", () => {
  assert.equal(availabilityFill(null), 0);
  assert.equal(availabilityFill(Number.NaN), 0);
  assert.equal(availabilityFill(1), 100);
  assert.equal(availabilityFill(0.96), 96);
  assert.equal(availabilityFill(0.71), 71);
  assert.equal(availabilityFill(-0.2), 0);
  assert.equal(availabilityFill(2), 100);
});

test("availabilityPercentText keeps sub-100 values honest", () => {
  assert.equal(availabilityPercentText(null), null);
  assert.equal(availabilityPercentText(undefined), null);
  assert.equal(availabilityPercentText(Number.NaN), null);
  assert.equal(availabilityPercentText(1), "100", "只有精确 100% 才显示 100");
  assert.equal(availabilityPercentText(0.9999), "99.99");
  assert.equal(availabilityPercentText(0.999), "99.9");
  // 四舍五入会让 99.9999 变成 100；这里用截断守住。
  assert.equal(availabilityPercentText(0.99999), "99.99");
  assert.equal(availabilityPercentText(0.9583), "95.83");
  assert.equal(availabilityPercentText(0.5), "50");
  assert.equal(availabilityPercentText(0.004), "0.4");
  assert.equal(availabilityPercentText(0.00004), "<0.01");
  assert.equal(availabilityPercentText(0), "0", "0% 仍然显示 0，颜色由 tone 决定");
  assert.equal(availabilityPercentText(2), "100", "越界脏数据按 100 处理");
});

test("availabilityPercent rounds and clamps, null stays null", () => {
  assert.equal(availabilityPercent(null), null);
  assert.equal(availabilityPercent(undefined), null);
  assert.equal(availabilityPercent(Number.NaN), null);
  assert.equal(availabilityPercent(1), 100);
  assert.equal(availabilityPercent(0.996), 100);
  assert.equal(availabilityPercent(0.5), 50);
  assert.equal(availabilityPercent(0.004), 0);
  assert.equal(availabilityPercent(-1), 0);
  assert.equal(availabilityPercent(2), 100);
});

test("availabilitySegmentPercentText keeps one decimal and never overstates", () => {
  // 6 小时里离线 1 小时 = 83.333…%，展示成 83.3%。
  assert.equal(availabilitySegmentPercentText(0.8333), "83.3");
  assert.equal(availabilitySegmentPercentText(0.8339), "83.3");
  assert.equal(availabilitySegmentPercentText(0.94), "94");
  assert.equal(availabilitySegmentPercentText(0.89), "89");
  assert.equal(availabilitySegmentPercentText(1), "100");
  assert.equal(availabilitySegmentPercentText(0.9999), "99.9");
  assert.equal(availabilitySegmentPercentText(0), "0");
  assert.equal(availabilitySegmentPercentText(0.0004), "<0.1");
  assert.equal(availabilitySegmentPercentText(null), null);
  assert.equal(availabilitySegmentPercentText(undefined), null);
  assert.equal(availabilitySegmentPercentText(Number.NaN), null);
});

test("hasSamples only reports true for at least one real bucket", () => {
  assert.equal(hasSamples([]), false);
  assert.equal(hasSamples([null, null, undefined]), false);
  assert.equal(hasSamples([null, { ts: 1, online_ratio: 1 }]), true);
});

test("reportedLatency hides missing values instead of showing 0 ms", () => {
  assert.equal(reportedLatency(null), null);
  assert.equal(reportedLatency(undefined), null);
  assert.equal(reportedLatency(Number.NaN), null);
  assert.equal(reportedLatency(Number.POSITIVE_INFINITY), null);
  assert.equal(reportedLatency(-1), null);
  assert.equal(reportedLatency(0), 0);
  assert.equal(reportedLatency(23), 23);
  assert.equal(reportedLatency(23.4), 23);
  assert.equal(reportedLatency(23.6), 24);
});

test("resourcePercent guards missing and zero totals", () => {
  assert.equal(resourcePercent(null, 100), null);
  assert.equal(resourcePercent(10, null), null);
  assert.equal(resourcePercent(10, 0), null);
  assert.equal(resourcePercent(Number.NaN, 100), null);
  assert.equal(resourcePercent(10, 100), 10);
  assert.equal(resourcePercent(150, 100), 100);
  assert.equal(resourcePercent(-5, 100), 0);
});

test("cpuPercent keeps 0 as a reading and treats missing / dirty data as unknown", () => {
  // 0 是「确实空闲」，不是「不知道」：不能显示 —，也不能不画条。
  assert.equal(cpuPercent(0), 0);
  assert.equal(cpuPercent(0.5), 0.5);
  assert.equal(cpuPercent(45), 45);
  assert.equal(cpuPercent(100), 100);
  // 旧主控不带 / 本轮没采到 → null。
  assert.equal(cpuPercent(null), null);
  assert.equal(cpuPercent(undefined), null);
  assert.equal(cpuPercent(Number.NaN), null);
  assert.equal(cpuPercent(Number.POSITIVE_INFINITY), null);
  // 脏数据夹在 0..100，不把进度条画到卡片外。
  assert.equal(cpuPercent(-7), 0);
  assert.equal(cpuPercent(137), 100);
});

test("cpuTone bands 80 / 95 without touching the 75 / 90 resource defaults", () => {
  // 未知 / 脏数据 → null（不画条，不是 primary）。
  assert.equal(cpuTone(null), null);
  assert.equal(cpuTone(undefined), null);
  assert.equal(cpuTone(Number.NaN), null);
  // <80 正常（primary）。
  assert.equal(cpuTone(0), "ok");
  assert.equal(cpuTone(45), "ok");
  assert.equal(cpuTone(79.9), "ok");
  // ≥80 warning（80 与 85 都在这一档）。
  assert.equal(cpuTone(80), "warn");
  assert.equal(cpuTone(85), "warn");
  assert.equal(cpuTone(94.9), "warn");
  // ≥95 destructive；95 同时满足两档，取更严重的一档。
  assert.equal(cpuTone(95), "severe");
  assert.equal(cpuTone(97), "severe");
  assert.equal(cpuTone(100), "severe");
  // 越界值先夹到范围内再分档。
  assert.equal(cpuTone(-1), "ok");
  assert.equal(cpuTone(120), "severe");
});

test("uptimeLabelKey keeps the highest meaningful unit and its next one", () => {
  const key = (days, hours, minutes) =>
    uptimeLabelKey({ days, hours, minutes });
  assert.equal(key(141, 1, 2), "publicStatus.server.uptimeDaysHours");
  assert.equal(key(2, 0, 5), "publicStatus.server.uptimeDays");
  assert.equal(key(0, 5, 10), "publicStatus.server.uptimeHoursMinutes");
  assert.equal(key(0, 5, 0), "publicStatus.server.uptimeHours");
  assert.equal(key(0, 0, 7), "publicStatus.server.uptimeMinutes");
  assert.equal(key(0, 0, 0), "publicStatus.server.uptimeJustNow");
});

test("uptimeParts floors to whole minutes and rejects unusable input", () => {
  assert.deepEqual(uptimeParts(0), { days: 0, hours: 0, minutes: 0 });
  // 不足一分钟按 0 分钟算，不四舍五入成「1 分钟」。
  assert.deepEqual(uptimeParts(59), { days: 0, hours: 0, minutes: 0 });
  assert.deepEqual(uptimeParts(60), { days: 0, hours: 0, minutes: 1 });
  assert.deepEqual(uptimeParts(3_599), { days: 0, hours: 0, minutes: 59 });
  assert.deepEqual(uptimeParts(3_600), { days: 0, hours: 1, minutes: 0 });
  assert.deepEqual(uptimeParts(86_400), { days: 1, hours: 0, minutes: 0 });
  // 参考截图里的「141 天 1 小时」：125 秒的零头被丢掉。
  assert.deepEqual(uptimeParts(141 * 86_400 + 3_600 + 125), {
    days: 141,
    hours: 1,
    minutes: 2,
  });

  assert.equal(uptimeParts(null), null);
  assert.equal(uptimeParts(undefined), null);
  assert.equal(uptimeParts(Number.NaN), null);
  assert.equal(uptimeParts(Number.POSITIVE_INFINITY), null);
  assert.equal(uptimeParts(-1), null);
});

const LOAD_SERVER = (id, online, load1) => ({ id, name: id, online, load1 });

test("busiestServer ignores offline and unreported loads, ties keep the first", () => {
  assert.equal(busiestServer([]), null);
  assert.equal(busiestServer([LOAD_SERVER("a", true, null)]), null);
  // 离线服务器的历史负载不能参与「最忙」的评选。
  assert.equal(busiestServer([LOAD_SERVER("a", false, 99)]), null);
  assert.equal(
    busiestServer([
      LOAD_SERVER("a", true, null),
      LOAD_SERVER("b", false, 99),
      LOAD_SERVER("c", true, Number.NaN),
    ]),
    null,
  );

  const top = busiestServer([
    LOAD_SERVER("a", true, 1.25),
    LOAD_SERVER("b", true, 3.5),
    LOAD_SERVER("c", true, 2),
  ]);
  assert.equal(top.id, "b");

  // 相同负载时保留列表里先出现的那台，结果稳定、不随排序抖动。
  const tie = busiestServer([
    LOAD_SERVER("first", true, 2),
    LOAD_SERVER("second", true, 2),
  ]);
  assert.equal(tie.id, "first");
});

test("averageUptime24h averages real samples only, clamping dirty ratios", () => {
  assert.equal(averageUptime24h([]), null);
  assert.equal(
    averageUptime24h([{ uptime_24h: null }, { uptime_24h: undefined }]),
    null,
  );
  assert.equal(
    averageUptime24h([
      { uptime_24h: Number.NaN },
      { uptime_24h: Number.POSITIVE_INFINITY },
    ]),
    null,
  );

  assert.equal(
    averageUptime24h([{ uptime_24h: 1 }, { uptime_24h: 0.5 }]),
    0.75,
  );
  // 没有采样的服务器不参与分母，否则会把它算成 0%。
  assert.equal(
    averageUptime24h([{ uptime_24h: 0.9 }, { uptime_24h: null }]),
    0.9,
  );
  // 越界的比例先夹到 0..1 再求均值。
  assert.equal(
    averageUptime24h([{ uptime_24h: 2 }, { uptime_24h: -1 }]),
    0.5,
  );
});

const HEADLINE_SERVER = (online, uptime_24h = 1, xray_running = online) => ({
  online,
  xray_running,
  uptime_24h,
});

test("statusHeadline picks one verdict from the online count", () => {
  assert.deepEqual(statusHeadline([]), {
    kind: "empty",
    total: 0,
    online: 0,
    abnormal: 0,
    offline: 0,
    lowAvailability: 0,
  });

  const allOnline = statusHeadline(
    Array.from({ length: 8 }, () => HEADLINE_SERVER(true)),
  );
  assert.deepEqual(allOnline, {
    kind: "all-online",
    total: 8,
    online: 8,
    abnormal: 0,
    offline: 0,
    lowAvailability: 0,
  });

  const partial = statusHeadline([
    ...Array.from({ length: 7 }, () => HEADLINE_SERVER(true)),
    HEADLINE_SERVER(false, 1, false),
  ]);
  assert.equal(partial.kind, "partial");
  assert.equal(partial.online, 7);
  assert.equal(partial.abnormal, 0);
  assert.equal(partial.total, 8);
  assert.equal(partial.offline, 1);

  const allOffline = statusHeadline(
    Array.from({ length: 8 }, () => HEADLINE_SERVER(false, 1, false)),
  );
  assert.deepEqual(allOffline, {
    kind: "all-offline",
    total: 8,
    online: 0,
    abnormal: 0,
    offline: 8,
    lowAvailability: 0,
  });
});

test("statusHeadline splits healthy / abnormal / offline exactly like the filter tabs", () => {
  // 在线 = online && xray_running !== false；异常 = online && xray_running === false；
  // 离线 = !online。三档互斥、合计 = total，和 `publicServerCounts` 同源。
  const headline = statusHeadline([
    HEADLINE_SERVER(true, 0.8), // 在线（低可用率单独计数）
    HEADLINE_SERVER(true, 1),
    HEADLINE_SERVER(true, 1),
    HEADLINE_SERVER(true, 1, false), // 异常
    HEADLINE_SERVER(true, 1, false), // 异常
    HEADLINE_SERVER(false, 1, false), // 离线
    HEADLINE_SERVER(false, 1, true), // 离线优先：心跳没了 xray 字段不可信
  ]);
  assert.equal(headline.total, 7);
  assert.equal(headline.online, 3);
  assert.equal(headline.abnormal, 2);
  assert.equal(headline.offline, 2);
  assert.equal(headline.online + headline.abnormal + headline.offline, 7);
  assert.equal(headline.kind, "partial");
  assert.equal(headline.lowAvailability, 1, "低于 95% 的机器单独计数");

  const counts = publicServerCounts([
    { online: true, xray_running: true },
    { online: true, xray_running: null },
    { online: true, xray_running: false },
    { online: false, xray_running: true },
  ]);
  const tabHeadline = statusHeadline([
    { online: true, xray_running: true, uptime_24h: 1 },
    { online: true, xray_running: null, uptime_24h: 1 },
    { online: true, xray_running: false, uptime_24h: 1 },
    { online: false, xray_running: true, uptime_24h: 1 },
  ]);
  assert.deepEqual(
    {
      online: tabHeadline.online,
      abnormal: tabHeadline.abnormal,
      offline: tabHeadline.offline,
    },
    { online: counts.online, abnormal: counts.abnormal, offline: counts.offline },
  );
});

test("statusHeadline treats all-abnormal nodes as still alive (partial, not offline)", () => {
  const headline = statusHeadline([
    HEADLINE_SERVER(true, 1, false),
    HEADLINE_SERVER(true, 1, false),
  ]);
  assert.equal(headline.kind, "partial");
  assert.equal(headline.online, 0);
  assert.equal(headline.abnormal, 2);
  assert.equal(headline.offline, 0);
});

test("statusHeadline treats 95% as the low-availability boundary", () => {
  const headline = statusHeadline([
    HEADLINE_SERVER(true, 0.95),
    HEADLINE_SERVER(true, 0.949),
    HEADLINE_SERVER(true, null),
    HEADLINE_SERVER(true, undefined),
    HEADLINE_SERVER(true, Number.NaN),
    HEADLINE_SERVER(true, Number.POSITIVE_INFINITY),
  ]);
  // 0.95 仍算达标；null / NaN / 无穷大都没有采样，不参与「偏低」计数。
  assert.equal(headline.lowAvailability, 1);
  assert.equal(headline.total, 6);
  assert.equal(headline.online, 6);
});

const pick = (dictionary, path) =>
  path.split(".").reduce((node, part) => node?.[part], dictionary);
const interpolate = (text, values = {}) =>
  text.replace(/\{(\w+)\}/g, (match, name) =>
    values[name] === undefined ? match : String(values[name]),
  );
const renderKey = (dictionary, text) =>
  interpolate(
    pick(dictionary, text.key.replace(/^publicStatus\./, "")),
    text.values,
  );

/** 全部在线的 8 台健康节点；四个结论测试共用这一份口径。 */
const ALL_ONLINE_8 = statusHeadline(
  Array.from({ length: 8 }, () => HEADLINE_SERVER(true)),
);
const PARTIAL_8 = statusHeadline([
  ...Array.from({ length: 7 }, () => HEADLINE_SERVER(true)),
  HEADLINE_SERVER(false, 1, false),
]);
const ALL_OFFLINE_8 = statusHeadline(
  Array.from({ length: 8 }, () => HEADLINE_SERVER(false, 1, false)),
);
/** 全部在线但有 1 台可用率低于 95%：主状态仍是「全部正常」，细节进副标。 */
const ALL_ONLINE_LOW = statusHeadline([
  HEADLINE_SERVER(true, 0.92),
  ...Array.from({ length: 7 }, () => HEADLINE_SERVER(true, 1)),
]);
/** 8 在线 / 2 降级 / 5 离线：与筛选 Tab 一一对应。 */
const ABNORMAL_8_2_5 = statusHeadline([
  ...Array.from({ length: 8 }, () => HEADLINE_SERVER(true)),
  ...Array.from({ length: 2 }, () => HEADLINE_SERVER(true, 1, false)),
  ...Array.from({ length: 5 }, () => HEADLINE_SERVER(false, 1, false)),
]);

test("statusVerdict keeps the left side a short qualitative verdict", () => {
  assert.equal(statusVerdict(statusHeadline([])), "empty");
  assert.equal(statusVerdict(ALL_ONLINE_8), "all-online");
  assert.equal(statusVerdict(PARTIAL_8), "partial");
  assert.equal(statusVerdict(ALL_OFFLINE_8), "all-offline");
  // 全部在线但有低可用率节点：主状态仍是「全部正常」，
  // 可用率偏低只在 24h 可用率卡的副标里说明，不改变台数结论。
  assert.equal(statusVerdict(ALL_ONLINE_LOW), "all-online");
  assert.equal(statusVerdict(ABNORMAL_8_2_5), "partial");
  // 低可用率不改变「全部离线」的主结论。
  assert.equal(
    statusVerdict(
      statusHeadline([HEADLINE_SERVER(false, 0.9), HEADLINE_SERVER(false, 1)]),
    ),
    "all-offline",
  );
});

test("statusHeadlineKey maps every verdict to a bilingual short sentence", () => {
  assert.deepEqual(statusHeadlineKey(statusHeadline([])), {
    key: "publicStatus.summary.noServers",
  });
  assert.deepEqual(statusHeadlineKey(ALL_ONLINE_8), {
    key: "publicStatus.hero.verdictAllOnline",
  });
  assert.deepEqual(statusHeadlineKey(PARTIAL_8), {
    key: "publicStatus.hero.verdictPartial",
  });
  assert.deepEqual(statusHeadlineKey(ALL_OFFLINE_8), {
    key: "publicStatus.hero.verdictAllOffline",
  });
  assert.deepEqual(statusHeadlineKey(ALL_ONLINE_LOW), {
    key: "publicStatus.hero.verdictAllOnline",
  });
  assert.deepEqual(statusHeadlineKey(ABNORMAL_8_2_5), {
    key: "publicStatus.hero.verdictPartial",
  });

  assert.equal(renderKey(zh.publicStatus, statusHeadlineKey(ALL_ONLINE_8)), "全部正常");
  assert.equal(renderKey(en.publicStatus, statusHeadlineKey(ALL_ONLINE_8)), "All normal");
  assert.equal(renderKey(zh.publicStatus, statusHeadlineKey(PARTIAL_8)), "部分节点异常");
  assert.equal(
    renderKey(en.publicStatus, statusHeadlineKey(PARTIAL_8)),
    "Some nodes degraded",
  );
  assert.equal(renderKey(zh.publicStatus, statusHeadlineKey(ALL_OFFLINE_8)), "全部离线");
  assert.equal(
    renderKey(en.publicStatus, statusHeadlineKey(ALL_OFFLINE_8)),
    "All offline",
  );
});

test("statusHeadlineCounts mirrors the filter tabs with a share for every bucket", () => {
  const counts = (headline) =>
    statusHeadlineCounts(headline).map(({ kind, value, key }) => ({
      kind,
      value,
      key,
    }));
  const shares = (headline) =>
    statusHeadlineCounts(headline).map(({ value, share }) => {
      assert.ok(
        Number.isFinite(share) && share >= 0 && share <= 1,
        `share 越界：${share}`,
      );
      return Math.round(share * 1000) / 1000;
    });
  assert.deepEqual(counts(ALL_ONLINE_8), [
    { kind: "online", value: 8, key: "publicStatus.hero.countOnline" },
    { kind: "abnormal", value: 0, key: "publicStatus.hero.countAbnormal" },
    { kind: "offline", value: 0, key: "publicStatus.hero.countOffline" },
  ]);
  assert.deepEqual(shares(ALL_ONLINE_8), [1, 0, 0]);
  assert.deepEqual(counts(PARTIAL_8), [
    { kind: "online", value: 7, key: "publicStatus.hero.countOnline" },
    { kind: "abnormal", value: 0, key: "publicStatus.hero.countAbnormal" },
    { kind: "offline", value: 1, key: "publicStatus.hero.countOffline" },
  ]);
  assert.deepEqual(shares(PARTIAL_8), [0.875, 0, 0.125]);
  assert.deepEqual(counts(ALL_OFFLINE_8), [
    { kind: "online", value: 0, key: "publicStatus.hero.countOnline" },
    { kind: "abnormal", value: 0, key: "publicStatus.hero.countAbnormal" },
    { kind: "offline", value: 8, key: "publicStatus.hero.countOffline" },
  ]);
  // 顺序固定为在线 → 降级 → 离线；比例条三段同序，合计 = 1。
  assert.deepEqual(counts(ABNORMAL_8_2_5), [
    { kind: "online", value: 8, key: "publicStatus.hero.countOnline" },
    { kind: "abnormal", value: 2, key: "publicStatus.hero.countAbnormal" },
    { kind: "offline", value: 5, key: "publicStatus.hero.countOffline" },
  ]);
  assert.deepEqual(shares(ABNORMAL_8_2_5), [0.533, 0.133, 0.333]);
  const totalShare = statusHeadlineCounts(ABNORMAL_8_2_5).reduce(
    (sum, item) => sum + item.share,
    0,
  );
  assert.ok(Math.abs(totalShare - 1) < 1e-9, `share 合计应为 1，实际 ${totalShare}`);
  assert.deepEqual(statusHeadlineCounts(statusHeadline([])), []);

  // 与筛选 Tab 的计数函数同源：三项互斥且合计 = 总数。
  const tabs = publicServerCounts([
    ...Array.from({ length: 8 }, () => ({ online: true, xray_running: true })),
    ...Array.from({ length: 2 }, () => ({ online: true, xray_running: false })),
    ...Array.from({ length: 5 }, () => ({ online: false, xray_running: false })),
  ]);
  assert.deepEqual(
    statusHeadlineCounts(ABNORMAL_8_2_5).map((item) => item.value),
    [tabs.online, tabs.abnormal, tabs.offline],
  );
});

test("statusLowAvailabilityKey only appears when the count is positive", () => {
  assert.equal(statusLowAvailabilityKey(ALL_ONLINE_8), null);
  assert.deepEqual(statusLowAvailabilityKey(ALL_ONLINE_LOW), {
    key: "publicStatus.hero.lowAvailability",
    values: { count: 1 },
  });

  const fiveLow = statusHeadline([
    ...Array.from({ length: 5 }, () => HEADLINE_SERVER(true, 0.9)),
    ...Array.from({ length: 3 }, () => HEADLINE_SERVER(true, 1)),
  ]);
  const text = statusLowAvailabilityKey(fiveLow);
  assert.deepEqual(text, {
    key: "publicStatus.hero.lowAvailability",
    values: { count: 5 },
  });
  assert.equal(renderKey(zh.publicStatus, text), "5 台可用率偏低");
  assert.equal(renderKey(en.publicStatus, text), "5 with low availability");
});

test("status count items render bilingual numbers and labels", () => {
  const renderCount = (dictionary, item) =>
    interpolate(
      pick(dictionary, item.key.replace(/^publicStatus\./, "")),
      { count: item.value },
    );
  const counts = statusHeadlineCounts(ABNORMAL_8_2_5);
  assert.deepEqual(
    counts.map((item) => renderCount(zh.publicStatus, item)),
    ["8 在线", "2 降级", "5 离线"],
  );
  assert.deepEqual(
    counts.map((item) => renderCount(en.publicStatus, item)),
    ["8 online", "2 degraded", "5 offline"],
  );

  const offlineOnly = statusHeadlineCounts(ALL_OFFLINE_8);
  assert.deepEqual(
    offlineOnly.map((item) => renderCount(zh.publicStatus, item)),
    ["0 在线", "0 降级", "8 离线"],
  );
});

test("totalOnlineRate sums both directions of online servers only", () => {
  assert.equal(totalOnlineRate([]), null);
  // 离线机器保留的是掉线前最后一次读数，不能算进「当前总速率」。
  assert.equal(
    totalOnlineRate([
      { online: false, net_rx_bps: 1_000, net_tx_bps: 2_000 },
    ]),
    null,
  );

  assert.equal(
    totalOnlineRate([
      { online: true, net_rx_bps: 100, net_tx_bps: 50 },
      { online: false, net_rx_bps: 9_999, net_tx_bps: 9_999 },
      { online: true, net_rx_bps: 25, net_tx_bps: 5 },
    ]),
    180,
  );
});

test("totalOnlineRate skips missing and dirty directions but keeps zero", () => {
  // 只有一侧有数据：只加有数据的一侧。
  assert.equal(
    totalOnlineRate([{ online: true, net_rx_bps: null, net_tx_bps: 300 }]),
    300,
  );
  // 两侧都没有数据才是 null（页面显示 —），不能把未知写成 0。
  assert.equal(
    totalOnlineRate([
      { online: true, net_rx_bps: null, net_tx_bps: null },
      { online: true },
    ]),
    null,
  );
  // 负数 / NaN / 无穷大是脏数据，不参与求和。
  assert.equal(
    totalOnlineRate([
      { online: true, net_rx_bps: -1, net_tx_bps: Number.NaN },
      { online: true, net_rx_bps: 10, net_tx_bps: 5 },
    ]),
    15,
  );
  // 真实测到的 0 是有效数据，显示 0 B/s，而不是 —。
  assert.equal(
    totalOnlineRate([{ online: true, net_rx_bps: 0, net_tx_bps: 0 }]),
    0,
  );
  assert.equal(
    totalOnlineRate([
      { online: true, net_rx_bps: 0, net_tx_bps: 0 },
      { online: true, net_rx_bps: 500, net_tx_bps: null },
    ]),
    500,
  );
});

test("public status paths are the list and one-level detail routes", () => {
  assert.equal(isPublicStatusPath("/status"), true);
  assert.equal(isPublicStatusPath("/status/"), true);
  assert.equal(isPublicStatusPath("/status/srv-hk"), true, "详情页是公开路由");
  assert.equal(isPublicStatusPath("/status/srv-hk/"), true);
  assert.equal(isPublicStatusPath("/status/srv-hk/nodes"), false);
  assert.equal(isPublicStatusPath("/statuses"), false);
  assert.equal(isPublicStatusPath("/"), false);
  assert.equal(isPublicStatusPath("/login"), false);

  assert.equal(publicStatusServerId("/status/srv-hk"), "srv-hk");
  assert.equal(publicStatusServerId("/status/srv-hk/"), "srv-hk");
  assert.equal(
    publicStatusServerId("/status/srv%2Fhk"),
    "srv/hk",
    "id 可能是编码过的",
  );
  assert.equal(publicStatusServerId("/status"), null);
  assert.equal(publicStatusServerId("/status/"), null);
  assert.equal(publicStatusServerId("/status/a/b"), null);
  assert.equal(publicStatusServerId("/status/%"), null, "坏编码不崩");
});

test("lowestAvailabilityBucket finds the earliest lowest sampled hour", () => {
  const bucket = (ts, online_ratio) => ({ ts, online_ratio });
  assert.equal(lowestAvailabilityBucket([]), null);
  assert.equal(lowestAvailabilityBucket(null), null);
  assert.equal(
    lowestAvailabilityBucket([null, { ts: 1, online_ratio: Number.NaN }]),
    null,
  );
  assert.deepEqual(
    lowestAvailabilityBucket([
      bucket(1, 1),
      bucket(2, 0.91),
      bucket(3, 0.91),
      bucket(4, 0.98),
    ]),
    { ts: 2, ratio: 0.91 },
    "并列取更早的一段",
  );
  assert.deepEqual(
    lowestAvailabilityBucket([bucket(1, 2), bucket(2, -1)]),
    { ts: 2, ratio: 0 },
    "越界比例先夹到 0..1",
  );
});

const SERVER = (overrides = {}) => ({
  id: "srv-1",
  name: "Hong Kong 01",
  online: true,
  xray_running: true,
  ...overrides,
});

test("matchesStatusFilter agrees with the card's own state mapping", () => {
  assert.equal(matchesStatusFilter(SERVER(), "all"), true);
  assert.equal(matchesStatusFilter(SERVER(), "online"), true);
  assert.equal(matchesStatusFilter(SERVER(), "offline"), false);
  assert.equal(matchesStatusFilter(SERVER({ xray_running: false }), "abnormal"), true);
  // 离线优先：online=false 时 Xray 字段不再决定状态。
  assert.equal(
    matchesStatusFilter(SERVER({ online: false, xray_running: false }), "offline"),
    true,
  );
  assert.equal(
    matchesStatusFilter(SERVER({ online: false, xray_running: false }), "abnormal"),
    false,
  );
  // 在线但 Xray 没上报：保持在线，不臆测异常。
  assert.equal(
    matchesStatusFilter(SERVER({ online: true, xray_running: null }), "online"),
    true,
  );
});

test("matchesServerQuery trims, ignores case and treats blank as all", () => {
  assert.equal(matchesServerQuery(SERVER(), ""), true);
  assert.equal(matchesServerQuery(SERVER(), "   "), true);
  assert.equal(matchesServerQuery(SERVER(), "hong"), true);
  assert.equal(matchesServerQuery(SERVER(), "KONG"), true);
  assert.equal(matchesServerQuery(SERVER(), "  kong  "), true);
  assert.equal(matchesServerQuery(SERVER(), "tokyo"), false);
});

test("filterPublicServers applies search and status together", () => {
  const servers = [
    SERVER({ id: "a", name: "Hong Kong 01" }),
    SERVER({ id: "b", name: "Hong Kong 02", online: false }),
    SERVER({ id: "c", name: "Tokyo 01", xray_running: false }),
  ];

  assert.deepEqual(
    filterPublicServers(servers, "all", "hong").map((s) => s.id),
    ["a", "b"],
  );
  assert.deepEqual(
    filterPublicServers(servers, "online", "hong").map((s) => s.id),
    ["a"],
  );
  assert.deepEqual(
    filterPublicServers(servers, "offline", "").map((s) => s.id),
    ["b"],
  );
  assert.deepEqual(
    filterPublicServers(servers, "abnormal", "").map((s) => s.id),
    ["c"],
  );
  assert.deepEqual(filterPublicServers(servers, "abnormal", "hong"), []);
});

test("publicServerCounts counts every tab from the same list", () => {
  const servers = [
    SERVER(),
    SERVER({ online: false }),
    SERVER({ xray_running: false }),
    SERVER({ online: true, xray_running: null }),
  ];
  assert.deepEqual(publicServerCounts(servers), {
    all: 4,
    online: 2,
    offline: 1,
    abnormal: 1,
  });
  assert.deepEqual(publicServerCounts([]), {
    all: 0,
    online: 0,
    offline: 0,
    abnormal: 0,
  });
});

test("statusGroupTabs hides the row until a server is actually grouped", () => {
  assert.deepEqual(statusGroupTabs([]), []);
  assert.deepEqual(
    statusGroupTabs([{ group_name: null }, {}, { group_name: "   " }]),
    [],
    "全部未分组时没有可筛选的分组，整行不渲染",
  );
});

test("statusGroupTabs counts each group, sorts named groups and puts ungrouped last", () => {
  assert.deepEqual(
    statusGroupTabs([
      { group_name: " 香港 " },
      { group_name: "香港" },
      { group_name: "日本" },
      { group_name: null },
      { group_name: "   " },
      { group_name: "香港 01" },
    ]),
    [
      { name: "日本", count: 1 },
      { name: "香港", count: 2 },
      { name: "香港 01", count: 1 },
      { name: null, count: 2 },
    ],
  );
});

test("statusGroupTabs omits the ungrouped tab when every server belongs to a group", () => {
  assert.deepEqual(
    statusGroupTabs([
      { group_name: "香港" },
      { group_name: "香港" },
      { group_name: "日本" },
    ]),
    [
      { name: "日本", count: 1 },
      { name: "香港", count: 2 },
    ],
  );
});

test("statusGroupTabs counts servers, not online servers", () => {
  const tabs = statusGroupTabs([
    { group_name: "香港", online: false },
    { group_name: "香港", online: true },
  ]);
  assert.deepEqual(tabs, [{ name: "香港", count: 2 }]);
});

test("matchesGroupFilter treats null as all and blank names as ungrouped", () => {
  assert.equal(matchesGroupFilter({ group_name: "香港" }, null), true);
  assert.equal(matchesGroupFilter({ group_name: null }, null), true);
  assert.equal(matchesGroupFilter({}, null), true);

  assert.equal(matchesGroupFilter({ group_name: null }, UNGROUPED_GROUP_KEY), true);
  assert.equal(matchesGroupFilter({}, UNGROUPED_GROUP_KEY), true);
  assert.equal(matchesGroupFilter({ group_name: "  " }, UNGROUPED_GROUP_KEY), true);
  assert.equal(matchesGroupFilter({ group_name: "香港" }, UNGROUPED_GROUP_KEY), false);

  // 与 normalizeGroupName 一致：去空白，但大小写仍敏感。
  assert.equal(matchesGroupFilter({ group_name: " 香港 " }, "香港"), true);
  assert.equal(matchesGroupFilter({ group_name: "香港" }, "日本"), false);
  assert.equal(matchesGroupFilter({ group_name: "hk" }, "HK"), false);
});

test("filterPublicServers intersects the group filter with status and search", () => {
  const servers = [
    SERVER({ id: "a", name: "HK 01", group_name: "香港" }),
    SERVER({ id: "b", name: "HK 02", group_name: "香港", online: false }),
    SERVER({ id: "c", name: "JP 01", group_name: "日本" }),
    SERVER({ id: "d", name: "U 01", group_name: null }),
  ];

  assert.deepEqual(
    filterPublicServers(servers, "all", "", "香港").map((s) => s.id),
    ["a", "b"],
  );
  assert.deepEqual(
    filterPublicServers(servers, "online", "", "香港").map((s) => s.id),
    ["a"],
  );
  assert.deepEqual(
    filterPublicServers(servers, "all", "hk", "香港").map((s) => s.id),
    ["a", "b"],
  );
  assert.deepEqual(
    filterPublicServers(servers, "all", "", UNGROUPED_GROUP_KEY).map((s) => s.id),
    ["d"],
  );
  assert.deepEqual(filterPublicServers(servers, "all", "jp", "香港"), []);
  // 不传分组时保持「全部」的旧行为。
  assert.deepEqual(
    filterPublicServers(servers, "all", "").map((s) => s.id),
    ["a", "b", "c", "d"],
  );
});

test("selecting a group alone shows that group's count over the total", () => {
  const servers = [
    SERVER({ id: "a", name: "HK 01", group_name: "香港" }),
    SERVER({ id: "b", name: "HK 02", group_name: "香港", online: false }),
    SERVER({ id: "c", name: "JP 01", group_name: "日本" }),
    SERVER({ id: "d", name: "U 01", group_name: null }),
  ];
  const [group] = statusGroupTabs(servers).filter((tab) => tab.name === "香港");

  // 分组按钮不再显示数量，右侧「清除筛选 x / y 台」是可见来源：
  // 只选中分组时 x = 该分组节点数，y = 全部节点数。
  assert.equal(group.count, 2);
  assert.equal(filterPublicServers(servers, "all", "", "香港").length, 2);
  assert.equal(servers.length, 4);
});

test("parseStatusView only accepts the two known layouts", () => {
  assert.equal(parseStatusView("grid"), "grid");
  assert.equal(parseStatusView("list"), "list");
  assert.equal(parseStatusView("table"), null);
  assert.equal(parseStatusView(""), null);
  assert.equal(parseStatusView(null), null);
  assert.equal(parseStatusView(undefined), null);
});

test("loadStatusView falls back to grid for missing, invalid or throwing storage", () => {
  const memory = (value) => ({
    getItem: (key) => {
      assert.equal(key, STATUS_VIEW_STORAGE_KEY);
      return value;
    },
  });
  assert.equal(loadStatusView(memory("list")), "list");
  assert.equal(loadStatusView(memory("grid")), "grid");
  assert.equal(loadStatusView(memory("nope")), DEFAULT_STATUS_VIEW);
  assert.equal(loadStatusView(memory(null)), DEFAULT_STATUS_VIEW);
  assert.equal(loadStatusView(null), DEFAULT_STATUS_VIEW);
  assert.equal(loadStatusView(undefined), DEFAULT_STATUS_VIEW);
  assert.equal(
    loadStatusView({
      getItem() {
        throw new Error("storage disabled");
      },
    }),
    DEFAULT_STATUS_VIEW,
  );
});

test("persistStatusView writes the view and swallows storage errors", () => {
  const keys = [];
  const values = [];
  persistStatusView(
    {
      setItem(key, value) {
        keys.push(key);
        values.push(value);
      },
    },
    "list",
  );
  assert.deepEqual(keys, [STATUS_VIEW_STORAGE_KEY]);
  assert.deepEqual(values, ["list"]);

  assert.doesNotThrow(() =>
    persistStatusView(
      {
        setItem() {
          throw new Error("quota exceeded");
        },
      },
      "grid",
    ),
  );
  assert.doesNotThrow(() => persistStatusView(null, "grid"));
});

test("status page dynamic i18n keys exist in both locales", () => {
  const keys = [
    "server.online",
    "server.offline",
    "server.abnormal",
    "server.xrayRunning",
    "server.xrayStopped",
    "server.rate",
    "server.rateHint",
    "server.trafficTotal",
    "server.trafficTotalHint",
    "server.trafficRx",
    "server.trafficTx",
    "server.uptimeDaysHours",
    "server.uptimeDays",
    "server.uptimeHoursMinutes",
    "server.uptimeHours",
    "server.uptimeMinutes",
    "server.uptimeJustNow",
    "server.availability24hHint",
    "server.notSet",
    "summary.busiest",
    "summary.busiestHint",
    "summary.averageUptime",
    "summary.uptime24hHint",
    "summary.today",
    "hero.verdictPartial",
    "hero.verdictAllOnline",
    "hero.verdictAllOffline",
    "hero.countOnline",
    "hero.countAbnormal",
    "hero.countOffline",
    "hero.lowAvailability",
    "hero.busiestLoad",
    "hero.averageLatency",
    "hero.averageUptime",
    "hero.totalRate",
    "hero.load",
    "hero.aria",
    "availability.ok",
    "availability.warn",
    "availability.down",
    "availability.unknown",
    "groups.all",
    "groups.ungrouped",
    "groups.emptyFilteredTitle",
    "groups.title",
  ];
  const pick = (dictionary, path) =>
    path.split(".").reduce((node, part) => node?.[part], dictionary);

  for (const key of keys) {
    assert.equal(typeof pick(zh.publicStatus, key), "string", `zh ${key}`);
    assert.equal(typeof pick(en.publicStatus, key), "string", `en ${key}`);
  }
});

test("isStatusStale keeps data fresh for two minutes and flags it after", () => {
  const nowMs = 1_800_000_000_000;
  const at = nowMs / 1_000;

  // 窗口内：59 秒、119 秒都还算新鲜。
  assert.equal(isStatusStale(nowMs, at - 59), false);
  assert.equal(isStatusStale(nowMs, at - 119), false);
  // 边界：整两分钟起就过期，之后一直是过期。
  assert.equal(isStatusStale(nowMs, at - STATUS_STALE_SECONDS), true);
  assert.equal(isStatusStale(nowMs, at - 180), true);
  assert.equal(STATUS_STALE_SECONDS, 120);
});

test("isStatusStale ignores a missing clock and future timestamps", () => {
  // 首帧还没读到时钟：不能把「未知」当成过期。
  assert.equal(isStatusStale(0, 1_700_000_000), false);
  // 时钟偏差导致的未来时间戳同样不算过期。
  assert.equal(isStatusStale(1_800_000_000_000, 1_800_000_100), false);
  assert.equal(isStatusStale(1_800_000_000_000, Number.NaN), false);
});

test("onlineRateByDirection sums each direction of online servers only", () => {
  // 没有任何在线节点：整组没有读数，页面画一个 —。
  assert.equal(onlineRateByDirection([]), null);
  assert.equal(
    onlineRateByDirection([
      { online: false, net_rx_bps: 1_000, net_tx_bps: 2_000 },
    ]),
    null,
  );

  assert.deepEqual(
    onlineRateByDirection([
      { online: true, net_rx_bps: 100, net_tx_bps: 50 },
      { online: false, net_rx_bps: 9_999, net_tx_bps: 9_999 },
      { online: true, net_rx_bps: 25, net_tx_bps: 5 },
    ]),
    { rx: 125, tx: 55 },
  );
});

test("onlineRateByDirection keeps a missing direction apart from zero", () => {
  // 只有一侧有数据：另一侧是 null（显示 —），不是 0 B/s。
  assert.deepEqual(
    onlineRateByDirection([{ online: true, net_rx_bps: null, net_tx_bps: 300 }]),
    { rx: null, tx: 300 },
  );
  assert.deepEqual(
    onlineRateByDirection([{ online: true, net_rx_bps: 300 }]),
    { rx: 300, tx: null },
  );
  // 真实测到的 0 是有效数据。
  assert.deepEqual(
    onlineRateByDirection([{ online: true, net_rx_bps: 0, net_tx_bps: 0 }]),
    { rx: 0, tx: 0 },
  );
});

test("onlineRateByDirection skips dirty values per direction", () => {
  assert.deepEqual(
    onlineRateByDirection([
      { online: true, net_rx_bps: -1, net_tx_bps: Number.NaN },
      { online: true, net_rx_bps: 10, net_tx_bps: null },
    ]),
    { rx: 10, tx: null },
  );
  // 两个方向都被脏数据污染 = 没有数据。
  assert.equal(
    onlineRateByDirection([
      { online: true, net_rx_bps: -5, net_tx_bps: Number.POSITIVE_INFINITY },
    ]),
    null,
  );
});

test("totalOnlineRate stays the sum of the two directions", () => {
  const servers = [
    { online: true, net_rx_bps: 100, net_tx_bps: 50 },
    { online: true, net_rx_bps: 25, net_tx_bps: null },
  ];
  const rate = onlineRateByDirection(servers);
  assert.equal(totalOnlineRate(servers), rate.rx + rate.tx);
});

test("the public status page polls every 20s and pauses while hidden", () => {
  assert.equal(PUBLIC_STATUS_POLL_MS, 20_000);
  assert.ok(PUBLIC_STATUS_POLL_MS < STATUS_STALE_SECONDS * 1_000);

  const queries = read("./queries.ts");
  assert.match(
    queries,
    /return PUBLIC_STATUS_POLL_MS/,
    "usePublicStatus 正常态必须用 20 秒的共享常量轮询",
  );
  assert.match(
    queries,
    /refetchIntervalInBackground:\s*false/,
    "页签隐藏时必须暂停轮询",
  );
  assert.match(
    queries,
    /visibilitychange/,
    "恢复可见必须由 visibilitychange 触发一次补拉",
  );
  assert.match(queries, /document\.visibilityState === "visible"/);
});

test("the hero shows average latency instead of repeating the online count", () => {
  const hero = read("../components/status/Hero.tsx");
  assert.match(hero, /averageLatency\(servers\)/);
  assert.match(hero, /hero\.averageLatency/);
  assert.match(hero, />\s*ms\s*</);
  assert.doesNotMatch(hero, /hero\.onlineRate/);
});

test("the hero splits the total rate into down/up with a settle pulse", () => {
  const hero = read("../components/status/Hero.tsx");
  // 总速率改由实时 map + HTTP 回退的 `usePublicRateTotals` 提供；
  // 「上下行拆分 / 20px 数字 / settle 动画」的版式契约保持不变。
  assert.match(hero, /usePublicRateTotals\(servers\)/);
  assert.match(hero, /ArrowDownIcon/);
  assert.match(hero, /ArrowUpIcon/);
  assert.match(hero, /value-settle/);
  assert.match(hero, /formatRatePairText/);
  assert.match(hero, /trafficRx/);
  assert.match(hero, /trafficTx/);
});

test("card traffic row leads every figure with an icon and three columns", () => {
  const card = read("../components/status/ServerCard.tsx");
  // 速率用方向箭头，累计用「箭头压线」区分「当前」与「累计」。
  assert.match(card, /ArrowDownIcon/);
  assert.match(card, /ArrowUpIcon/);
  assert.match(card, /ArrowDownToLineIcon/);
  assert.match(card, /ArrowUpToLineIcon/);
  // 第三列：到期 + 价格。
  assert.match(card, /CalendarClockIcon/);
  assert.match(card, /CoinsIcon/);
  // md 三列；<md 两列，账期组横跨两列换到第三行。
  assert.match(
    card,
    /md:grid-cols-\[minmax\(0,1fr\)_minmax\(0,1fr\)_minmax\(0,1\.35fr\)\]/,
  );
  assert.match(card, /col-span-2/);
  assert.match(card, /publicBilling\(server\)/);
  // 第三列永远存在：不再用 `billing ?` 条件渲染，缺项显示「未配置」。
  assert.doesNotMatch(card, /billing\s*&&/);
  assert.doesNotMatch(card, /\{billing\s*\?/);
  assert.match(card, /server\.notSet/);
  assert.match(card, /未配置|notSet/);
});

test("card is a link with the same hover edge, not a fake button", () => {
  const card = read("../components/status/ServerCard.tsx");
  // 整张卡进入详情：真实 <Link>，不是 role=button 的手写状态机。
  assert.match(card, /<Link/);
  assert.match(
    card,
    /to=\{`\/status\/\$\{encodeURIComponent\(server\.id\)\}`\}/,
  );
  assert.match(card, /publicStatus\.detail\.open/);
  assert.match(card, /ChevronRightIcon/);
  // 悬停仍只是 1px 主色 + 阴影，不做单选状态。
  assert.match(card, /group-hover:ring-1/);
  assert.match(card, /group-hover:ring-primary\/70/);
  assert.match(card, /group-hover:shadow-sm/);
  assert.doesNotMatch(card, /hover:ring-2|group-hover:ring-2/);
  assert.doesNotMatch(card, /aria-pressed/);
  assert.doesNotMatch(card, /toggleSelected/);
  assert.doesNotMatch(card, /role="button"/);
  assert.doesNotMatch(card, /cursor-pointer/);
  // 状态 chip / 状态点仍由 state 决定。
  assert.match(card, /<StatusChip state=\{state\}/);
});

test("expiryDays counts UTC+8 business days", () => {
  // 2026-11-20 12:00 (UTC+8)
  const now = Date.UTC(2026, 10, 20, 4, 0, 0);
  assert.equal(expiryDays("2026-12-17", now), 27);
  assert.equal(expiryDays("2026-11-20", now), 0);
  assert.equal(expiryDays("2026-11-19", now), -1);
  assert.equal(expiryDays("2027-01-01", now), 42);
});

test("expiryDays follows the UTC+8 calendar across midnight", () => {
  // 2026-11-20 00:30 (UTC+8) —— 浏览器在 UTC-8 仍是 11-19。
  const justAfterMidnight = Date.UTC(2026, 10, 19, 16, 30, 0);
  assert.equal(expiryDays("2026-11-20", justAfterMidnight), 0);
  // 2026-11-19 23:59 (UTC+8) 还差一分钟到 20 日。
  const beforeMidnight = Date.UTC(2026, 10, 19, 15, 59, 0);
  assert.equal(expiryDays("2026-11-20", beforeMidnight), 1);
  assert.equal(expiryDays("2026-11-19", beforeMidnight), 0);
});

test("expiryDays rejects missing and malformed dates", () => {
  assert.equal(expiryDays(null), null);
  assert.equal(expiryDays(undefined), null);
  assert.equal(expiryDays(""), null);
  assert.equal(expiryDays("   "), null);
  assert.equal(expiryDays("2026-2-1"), null);
  assert.equal(expiryDays("2026/12/17"), null);
  assert.equal(expiryDays("2026-02-30"), null);
  assert.equal(expiryDays("not-a-date"), null);
  // 闰日是真日期。
  assert.equal(expiryDays("2028-02-29", Date.UTC(2028, 1, 28, 4)), 1);
});

test("expiryLabel covers expired, today, tomorrow and N days", () => {
  assert.deepEqual(expiryLabel(-1), { key: "publicStatus.server.expired" });
  assert.deepEqual(expiryLabel(0), { key: "publicStatus.server.expiresToday" });
  assert.deepEqual(expiryLabel(1), {
    key: "publicStatus.server.expiresTomorrow",
  });
  assert.deepEqual(expiryLabel(27), {
    key: "publicStatus.server.expiresInDays",
    values: { days: 27 },
  });
});

test("formatPrice maps known currencies to symbols and others to codes", () => {
  assert.equal(formatPrice(26800, "CNY"), "¥268.00");
  assert.equal(formatPrice(1200, "usd"), "$12.00");
  assert.equal(formatPrice(990, "EUR"), "€9.90");
  // 未知币种显示代码，不猜符号。
  assert.equal(formatPrice(26800, "JPY"), "JPY 268.00");
  assert.equal(formatPrice(123456789, "JPY"), "JPY 1,234,567.89");
  // 0 是有效价格（免费额度），不能当成缺失。
  assert.equal(formatPrice(0, "CNY"), "¥0.00");
});

test("formatPrice hides the whole group when price or currency is missing", () => {
  assert.equal(formatPrice(null, "CNY"), null);
  assert.equal(formatPrice(undefined, "CNY"), null);
  assert.equal(formatPrice(Number.NaN, "CNY"), null);
  assert.equal(formatPrice(-1, "CNY"), null);
  assert.equal(formatPrice(100, null), null);
  assert.equal(formatPrice(100, "   "), null);
  assert.equal(normalizeCurrency(" cny "), "CNY");
  assert.equal(normalizeCurrency(null), null);
  assert.equal(formatPriceCents(26800), "268.00");
});

test("billingCycleKey maps the three cycles and rejects anything else", () => {
  assert.equal(
    billingCycleKey("monthly"),
    "publicStatus.server.cycle.monthly",
  );
  assert.equal(billingCycleKey(" Yearly "), "publicStatus.server.cycle.yearly");
  assert.equal(billingCycleKey("once"), "publicStatus.server.cycle.once");
  assert.equal(billingCycleKey("weekly"), null);
  assert.equal(billingCycleKey(null), null);
  assert.equal(billingCycleKey(undefined), null);
});

test("publicBilling keeps the third column and nulls only missing fields", () => {
  const now = Date.UTC(2026, 10, 20, 4, 0, 0);
  const full = {
    paid_until: "2026-12-17",
    price_cents: 26800,
    currency: "CNY",
    billing_cycle: "monthly",
  };
  assert.deepEqual(publicBilling(full, now), {
    paidUntil: "2026-12-17",
    days: 27,
    price: "¥268.00",
    cycleKey: "publicStatus.server.cycle.monthly",
  });

  // 缺哪项就哪项是 null；整个对象永远存在，第三列不会消失。
  assert.deepEqual(publicBilling({ ...full, paid_until: null }, now), {
    paidUntil: null,
    days: null,
    price: "¥268.00",
    cycleKey: "publicStatus.server.cycle.monthly",
  });
  assert.deepEqual(publicBilling({ ...full, paid_until: undefined }, now), {
    paidUntil: null,
    days: null,
    price: "¥268.00",
    cycleKey: "publicStatus.server.cycle.monthly",
  });
  assert.deepEqual(publicBilling({ ...full, price_cents: null }, now), {
    paidUntil: "2026-12-17",
    days: 27,
    price: null,
    cycleKey: "publicStatus.server.cycle.monthly",
  });
  assert.deepEqual(publicBilling({ ...full, currency: null }, now), {
    paidUntil: "2026-12-17",
    days: 27,
    price: null,
    cycleKey: "publicStatus.server.cycle.monthly",
  });
  assert.deepEqual(publicBilling({ ...full, billing_cycle: null }, now), {
    paidUntil: "2026-12-17",
    days: 27,
    price: "¥268.00",
    cycleKey: null,
  });
  assert.deepEqual(publicBilling({}, now), {
    paidUntil: null,
    days: null,
    price: null,
    cycleKey: null,
  });

  // 字段在但值非法，只让对应项变成 null。
  assert.deepEqual(publicBilling({ ...full, paid_until: "2026-02-30" }, now), {
    paidUntil: null,
    days: null,
    price: "¥268.00",
    cycleKey: "publicStatus.server.cycle.monthly",
  });
  assert.deepEqual(publicBilling({ ...full, billing_cycle: "weekly" }, now), {
    paidUntil: "2026-12-17",
    days: 27,
    price: "¥268.00",
    cycleKey: null,
  });
  assert.deepEqual(publicBilling({ ...full, price_cents: -100 }, now), {
    paidUntil: "2026-12-17",
    days: 27,
    price: null,
    cycleKey: "publicStatus.server.cycle.monthly",
  });
});

test("billing copy is bilingual and the cycles stay short", () => {
  assert.equal(zh.publicStatus.server.notSet, "未配置");
  assert.equal(en.publicStatus.server.notSet, "Not set");
  assert.equal(zh.publicStatus.server.cycle.monthly, "月");
  assert.equal(zh.publicStatus.server.cycle.yearly, "年");
  assert.equal(zh.publicStatus.server.cycle.once, "一次性");
  assert.equal(en.publicStatus.server.cycle.monthly, "mo");
  assert.equal(en.publicStatus.server.cycle.yearly, "yr");
  assert.equal(en.publicStatus.server.cycle.once, "one-time");
  assert.equal(zh.publicStatus.server.expiresToday, "今天到期");
  assert.equal(zh.publicStatus.server.expired, "已过期");
  assert.equal(en.publicStatus.server.expiresToday, "Expires today");
  assert.equal(en.publicStatus.server.expired, "Expired");
});

test("billingCycleText renders count + unit for the new contract", () => {
  assert.deepEqual(
    billingCycleText({ billing_cycle_count: 1, billing_cycle_unit: "month" }),
    {
      unit: "month",
      count: 1,
      labelKey: "publicStatus.server.cycle.monthOne",
      suffixKey: "publicStatus.server.cycle.monthly",
      days: 30,
    },
  );

  assert.deepEqual(
    billingCycleText({ billing_cycle_count: 3, billing_cycle_unit: "month" }),
    {
      unit: "month",
      count: 3,
      labelKey: "publicStatus.server.cycle.months",
      labelValues: { count: 3 },
      suffixKey: "publicStatus.server.cycle.months",
      suffixValues: { count: 3 },
      days: 90,
    },
  );

  assert.deepEqual(
    billingCycleText({ billing_cycle_count: 2, billing_cycle_unit: "year" }),
    {
      unit: "year",
      count: 2,
      labelKey: "publicStatus.server.cycle.years",
      labelValues: { count: 2 },
      suffixKey: "publicStatus.server.cycle.years",
      suffixValues: { count: 2 },
      days: 730,
    },
  );

  assert.deepEqual(
    billingCycleText({ billing_cycle_count: 1, billing_cycle_unit: "once" }),
    {
      unit: "once",
      count: 1,
      labelKey: "publicStatus.server.cycle.once",
      suffixKey: "publicStatus.server.cycle.once",
      days: null,
    },
  );

  // 大写的单位也认；一次性忽略数量里的脏值。
  assert.equal(
    billingCycleText({ billing_cycle_count: 5, billing_cycle_unit: " MONTH " })
      .count,
    5,
  );
  assert.equal(
    billingCycleText({ billing_cycle_count: 99, billing_cycle_unit: "once" })
      .count,
    1,
  );
});

test("billingCycleText falls back to the legacy billing_cycle", () => {
  const legacy = (cycle) => billingCycleText({ billing_cycle: cycle });

  // 旧数据只承载「一个周期」：monthly → 1 个月。
  assert.deepEqual(legacy("monthly"), {
    unit: "month",
    count: 1,
    labelKey: "publicStatus.server.cycle.monthOne",
    suffixKey: "publicStatus.server.cycle.monthly",
    days: 30,
  });
  assert.equal(legacy(" Yearly ").unit, "year");
  assert.equal(legacy(" Yearly ").suffixKey, "publicStatus.server.cycle.yearly");
  assert.equal(legacy("once").suffixKey, "publicStatus.server.cycle.once");
  assert.equal(legacy("weekly"), null);
  assert.equal(legacy(null), null);
  assert.equal(legacy(undefined), null);

  // 新字段缺一半 / 脏值 → 回落到旧数据。
  const fallback = {
    billing_cycle: "yearly",
    billing_cycle_count: 3,
    billing_cycle_unit: null,
  };
  assert.deepEqual(billingCycleText(fallback), legacy("yearly"));
  assert.deepEqual(
    billingCycleText({
      billing_cycle: "monthly",
      billing_cycle_count: null,
      billing_cycle_unit: "month",
    }),
    legacy("monthly"),
  );
  assert.deepEqual(
    billingCycleText({
      billing_cycle: "monthly",
      billing_cycle_count: 0,
      billing_cycle_unit: "month",
    }),
    legacy("monthly"),
  );
  assert.deepEqual(
    billingCycleText({
      billing_cycle: "monthly",
      billing_cycle_count: 1201,
      billing_cycle_unit: "month",
    }),
    legacy("monthly"),
  );
  assert.deepEqual(
    billingCycleText({
      billing_cycle: "monthly",
      billing_cycle_count: 1.5,
      billing_cycle_unit: "month",
    }),
    legacy("monthly"),
  );
  assert.deepEqual(
    billingCycleText({
      billing_cycle: "monthly",
      billing_cycle_count: 3,
      billing_cycle_unit: "week",
    }),
    legacy("monthly"),
  );

  // 新字段完整时优先于旧字段。
  assert.equal(
    billingCycleText({
      billing_cycle: "monthly",
      billing_cycle_count: 2,
      billing_cycle_unit: "year",
    }).unit,
    "year",
  );
  // 两者都没有 = 未配置。
  assert.deepEqual(billingCycleText({}), null);
  assert.deepEqual(
    billingCycleText({
      billing_cycle: null,
      billing_cycle_count: null,
      billing_cycle_unit: null,
    }),
    null,
  );
});

test("cycle copy covers singular, plural and one-time in both locales", () => {
  assert.equal(zh.publicStatus.server.cycle.monthOne, "1 个月");
  assert.equal(zh.publicStatus.server.cycle.months, "{count} 个月");
  assert.equal(zh.publicStatus.server.cycle.yearOne, "1 年");
  assert.equal(zh.publicStatus.server.cycle.years, "{count} 年");
  assert.equal(en.publicStatus.server.cycle.monthOne, "1 month");
  assert.equal(en.publicStatus.server.cycle.months, "{count} months");
  assert.equal(en.publicStatus.server.cycle.yearOne, "1 year");
  assert.equal(en.publicStatus.server.cycle.years, "{count} years");
  // 价格后缀在数量 1 时省略数字，复用旧的短词。
  assert.equal(zh.publicStatus.server.cycle.monthly, "月");
  assert.equal(zh.publicStatus.server.cycle.yearly, "年");
  assert.equal(en.publicStatus.server.cycle.monthly, "mo");
  assert.equal(en.publicStatus.server.cycle.yearly, "yr");
});

const COLUMN_NOW = Date.UTC(2026, 10, 20, 4, 0, 0); // 2026-11-20 12:00 UTC+8

test("expiryColumn keeps the date, flags expired and soon within 7 days", () => {
  assert.equal(EXPIRY_SOON_DAYS, 7);
  // 27 天后：普通日期，muted。
  assert.deepEqual(expiryColumn({ paid_until: "2026-12-17" }, COLUMN_NOW), {
    expired: false,
    soon: false,
    date: "2026-12-17",
  });
  // 正好 7 天后仍算「接近」（含边界）。
  assert.deepEqual(expiryColumn({ paid_until: "2026-11-27" }, COLUMN_NOW), {
    expired: false,
    soon: true,
    date: "2026-11-27",
  });
  // 今天到期：soon，不是 expired。
  assert.deepEqual(expiryColumn({ paid_until: "2026-11-20" }, COLUMN_NOW), {
    expired: false,
    soon: true,
    date: "2026-11-20",
  });
  // 已过期：expired，不再标 soon。
  assert.deepEqual(expiryColumn({ paid_until: "2026-11-19" }, COLUMN_NOW), {
    expired: true,
    soon: false,
    date: "2026-11-19",
  });
  // 缺失 / 非法日期：日期为 null，由组件写 —。
  for (const value of [null, undefined, "", "2026-02-30", "2026-2-1"]) {
    assert.deepEqual(expiryColumn({ paid_until: value }, COLUMN_NOW), {
      expired: false,
      soon: false,
      date: null,
    });
  }
});

test("renewalColumn reuses billing price and cycle parsing", () => {
  const full = {
    price_cents: 26800,
    currency: "CNY",
    billing_cycle: "monthly",
  };
  const monthly = renewalColumn(full);
  assert.equal(monthly.price, "¥268.00");
  assert.deepEqual(monthly.cycle, billingCycleText(full));

  const threeMonths = {
    price_cents: 268000,
    currency: "CNY",
    billing_cycle_count: 3,
    billing_cycle_unit: "month",
  };
  assert.equal(renewalColumn(threeMonths).cycle.count, 3);
  assert.equal(renewalColumn(threeMonths).cycle.unit, "month");

  // 缺价格或币种：价格 null；组件据此写 —，不拼半截金额。
  assert.equal(renewalColumn({ ...full, price_cents: null }).price, null);
  assert.equal(renewalColumn({ ...full, currency: " " }).price, null);
  assert.equal(renewalColumn({ ...full, price_cents: -1 }).price, null);
  // 缺周期：cycle null，价格仍可解析，但组件要求三项齐全。
  assert.equal(renewalColumn({ ...full, billing_cycle: null }).cycle, null);
  assert.equal(renewalColumn({ ...full, billing_cycle: "weekly" }).cycle, null);
  // 0 元是合法价格（免费），不能当成缺失。
  assert.equal(renewalColumn({ ...full, price_cents: 0 }).price, "¥0.00");
});

test("renewalPeriodText uses / for one period and 每 for multi-period", () => {
  assert.deepEqual(
    renewalPeriodText(billingCycleText({ billing_cycle: "monthly" })),
    { key: "publicStatus.server.cycle.monthly" },
  );
  assert.deepEqual(
    renewalPeriodText(billingCycleText({ billing_cycle: "yearly" })),
    { key: "publicStatus.server.cycle.yearly" },
  );
  assert.deepEqual(
    renewalPeriodText(billingCycleText({ billing_cycle: "once" })),
    { key: "publicStatus.server.cycle.once" },
  );
  assert.deepEqual(
    renewalPeriodText(
      billingCycleText({ billing_cycle_count: 3, billing_cycle_unit: "month" }),
    ),
    { key: "publicStatus.server.cycle.everyMonths", values: { count: 3 } },
  );
  assert.deepEqual(
    renewalPeriodText(
      billingCycleText({ billing_cycle_count: 2, billing_cycle_unit: "year" }),
    ),
    { key: "publicStatus.server.cycle.everyYears", values: { count: 2 } },
  );
});

test("the list columns and every-N cycle copy exist in both locales", () => {
  assert.equal(zh.publicStatus.table.uptime, "在线时间");
  assert.equal(en.publicStatus.table.uptime, "Uptime");
  assert.equal(zh.publicStatus.table.expires, "到期时间");
  assert.equal(en.publicStatus.table.expires, "Expiry");
  assert.equal(zh.publicStatus.table.renewal, "续费");
  assert.equal(en.publicStatus.table.renewal, "Renewal");
  assert.equal(zh.publicStatus.server.cycle.everyMonths, "每 {count} 个月");
  assert.equal(en.publicStatus.server.cycle.everyMonths, "every {count} months");
  assert.equal(zh.publicStatus.server.cycle.everyYears, "每 {count} 年");
  assert.equal(en.publicStatus.server.cycle.everyYears, "every {count} years");
});

test("card and detail render the cycle suffix from billingCycleText", () => {
  const card = read("../components/status/ServerCard.tsx");
  assert.match(card, /billingCycleText\(server\)/);
  assert.match(card, /cycle\.suffixKey/);
  assert.match(card, /cycle\.suffixValues/);

  const detail = read("../pages/StatusDetail.tsx");
  assert.match(detail, /billingCycleText\(server\)/);
  assert.match(detail, /cycle\.suffixKey/);
  // 周期天数跟着数量走（3 个月 = 90 天），不再写死 30 / 365。
  assert.match(detail, /const cycleDays = cycle\?\.days \?\? null/);
});

test("the hero uses average latency as the first KPI in both languages", () => {
  assert.equal(zh.publicStatus.hero.averageLatency, "平均延迟");
  assert.equal(en.publicStatus.hero.averageLatency, "Avg latency");
  // 数值仍是平均值，但标签不再写「平均」：与去掉进度条后的折线一致。
  assert.equal(zh.publicStatus.hero.averageUptime, "24h 可用率");
  assert.equal(en.publicStatus.hero.averageUptime, "24h uptime");
  assert.equal(zh.publicStatus.hero.totalRate, "当前总速率");
});

test("summarizeAvailability derives outages, coverage and extremes", () => {
  const bucket = (ts, online_ratio) => ({ ts, online_ratio });
  const fill = (hours) =>
    Array.from({ length: 24 }, (_, index) =>
      hours[index] === undefined ? bucket(index, 1) : hours[index],
    );

  const healthy = summarizeAvailability(fill({}));
  assert.equal(healthy.sampled, 24);
  assert.equal(healthy.coverageRatio, 1);
  assert.equal(healthy.outageCount, 0);
  assert.equal(healthy.outageHours, 0);
  assert.deepEqual(healthy.lowest, { ts: 0, ratio: 1 });
  assert.deepEqual(healthy.highest, { ts: 0, ratio: 1 });

  const incident = fill({
    2: null,
    3: null,
    8: bucket(8, 0),
    9: bucket(9, 0),
    10: bucket(10, 1),
    15: bucket(15, 0),
    18: null,
  });
  const summary = summarizeAvailability(incident);
  assert.equal(summary.sampled, 21);
  assert.equal(summary.coverageRatio, 21 / 24);
  assert.equal(summary.outageCount, 2, "8-9 与 15 是两段");
  assert.equal(summary.outageHours, 3);
  assert.deepEqual(summary.lowest, { ts: 8, ratio: 0 });
  assert.deepEqual(summary.highest, { ts: 0, ratio: 1 });
  assert.equal(summary.longestNormalHours, 5, "19-23 是连续 5 小时");
  assert.deepEqual(summary.outagePeriods, [
    { startTs: 8, endTs: 3609, hours: 2 },
    { startTs: 15, endTs: 3615, hours: 1 },
  ]);

  const gapped = summarizeAvailability(
    fill({
      4: bucket(4, 0),
      5: null,
      6: bucket(6, 0),
    }),
  );
  assert.equal(gapped.outageCount, 2, "null 打断连续中断");
  assert.equal(gapped.outageHours, 2);
  assert.deepEqual(gapped.outagePeriods, [
    { startTs: 4, endTs: 3604, hours: 1 },
    { startTs: 6, endTs: 3606, hours: 1 },
  ]);

  // 不足一小时的部分失败也必须算中断：不能只有整小时 online_ratio === 0 才被标。
  const partial = summarizeAvailability(fill({ 5: bucket(5, 0.5) }));
  assert.equal(partial.outageCount, 1, "有失败探测的部分小时应标为中断");
  assert.equal(partial.outageHours, 1);
  assert.deepEqual(partial.outagePeriods, [
    { startTs: 5, endTs: 3605, hours: 1 },
  ]);
  const partialConclusion = availabilityConclusion(partial, 15);
  assert.equal(partialConclusion.key, "publicStatus.detail.summary.outageMinutesOne");
  assert.equal(partialConclusion.values.minutes, 15);
  // 比例 0.99 也是「有失败探测」，同样计中断（不再是只有 0% 才计）。
  const low99 = summarizeAvailability(fill({ 9: bucket(9, 0.99) }));
  assert.equal(low99.outageCount, 1);

  const empty = summarizeAvailability(Array.from({ length: 24 }, () => null));
  assert.equal(empty.sampled, 0);
  assert.equal(empty.coverageRatio, null);
  assert.equal(empty.outageCount, null, "无采样不能显示 0 次");
  assert.equal(empty.outageHours, null);
  assert.equal(empty.lowest, null);
  assert.equal(empty.highest, null);
  assert.equal(empty.longestNormalHours, null);
  assert.equal(empty.outagePeriods, null);
});

test("availabilityConclusion speaks in whole sentences", () => {
  const healthy = summarizeAvailability(
    Array.from({ length: 24 }, (_, ts) => ({ ts, online_ratio: 1 })),
  );
  assert.deepEqual(availabilityConclusion(healthy), {
    key: "publicStatus.detail.summary.healthy",
  });

  const empty = summarizeAvailability(Array.from({ length: 24 }, () => null));
  assert.deepEqual(availabilityConclusion(empty), {
    key: "publicStatus.detail.summary.noSamples",
  });

  const incident = summarizeAvailability(
    Array.from({ length: 24 }, (_, ts) => ({
      ts,
      online_ratio: ts === 8 || ts === 9 || ts === 15 ? 0 : 1,
    })),
  );
  // 8-9 与 15 是两段中断；精确分钟优先。
  assert.deepEqual(availabilityConclusion(incident, 192), {
    key: "publicStatus.detail.summary.outage",
    values: { count: 2, hours: 3, minutes: 12 },
  });
  // 精确分钟缺失时回落到整小时近似（3 个 0% 桶 = 3 小时）。
  assert.deepEqual(availabilityConclusion(incident, undefined), {
    key: "publicStatus.detail.summary.outageHours",
    values: { count: 2, hours: 3 },
  });
  // 后端明确 null：即便小时桶能算出近似值，也只报次数，不把未知写成具体时长。
  assert.deepEqual(
    availabilityConclusion({ sampled: 24, outageCount: 2, outageHours: 3 }, null),
    {
      key: "publicStatus.detail.summary.outageUnknown",
      values: { count: 2 },
    },
  );
  // 单数用 One 键，英文不会出现 "1 outages"。
  assert.deepEqual(
    availabilityConclusion({ sampled: 24, outageCount: 1, outageHours: 0 }, 0),
    {
      key: "publicStatus.detail.summary.outageLessThanMinuteOne",
      values: { count: 1 },
    },
  );
  assert.deepEqual(
    availabilityConclusion({ sampled: 24, outageCount: 1, outageHours: 1 }, 90),
    {
      key: "publicStatus.detail.summary.outageOne",
      values: { count: 1, hours: 1, minutes: 30 },
    },
  );
});

/* ------------------------------------------------------------------ */
/* 轮询瞬时失败：保留旧数据，只有首屏失败才整页错误                     */
/* ------------------------------------------------------------------ */

test("publicStatusPhase keeps a last-good snapshot after a transient poll failure", () => {
  // 首屏从未成功：整页错误。
  assert.equal(
    publicStatusPhase({
      hasData: false,
      isError: true,
      notFound: false,
      serverCount: 0,
    }),
    "error",
  );
  // 已经有快照：轮询失败只是「这次刷新失败」，页面继续可用。
  assert.equal(
    publicStatusPhase({
      hasData: true,
      isError: true,
      notFound: false,
      serverCount: 3,
    }),
    "ready",
  );
  assert.equal(
    publicStatusPhase({
      hasData: true,
      isError: true,
      notFound: false,
      serverCount: 0,
    }),
    "empty",
  );
  // 公开页被关闭（404）永远优先：这是设置，不是故障。
  assert.equal(
    publicStatusPhase({
      hasData: true,
      isError: true,
      notFound: true,
      serverCount: 3,
    }),
    "disabled",
  );
  assert.equal(
    publicStatusPhase({
      hasData: false,
      isError: false,
      notFound: false,
    }),
    "loading",
  );
});

test("public times are explicitly labelled UTC+8 in both locales", () => {
  for (const [locale, messages] of [
    ["zh-CN", zh],
    ["en", en],
  ]) {
    assert.equal(messages.publicStatus.timezone, "UTC+8", locale);
    assert.match(messages.publicStatus.updatedAt, /UTC\+8/, locale);
    assert.match(messages.publicStatus.error.lastSuccess, /UTC\+8/, locale);
  }
});

test("the public page renders a non-blocking stale banner instead of unmounting content", () => {
  const status = read("../pages/Status.tsx");
  assert.match(
    read("../components/status/StaleBanner.tsx"),
    /data-slot="public-status-stale-banner"/,
  );
  // 提示条只在已有数据时出现；内容组件保持挂载，筛选 / 搜索状态不会丢。
  assert.match(status, /const staleError = status\.isError && status\.data !== undefined/);
  assert.match(status, /<StatusContent data=\{status\.data\} \/>/);
  assert.doesNotMatch(
    status,
    /phase === "error" && status\.dataUpdatedAt/,
    "lastSuccessAt 不能只在整页错误时计算",
  );
});

test("the hero rate no longer remounts (and re-animates) on every update", () => {
  const hero = read("../components/status/Hero.tsx");
  // 首次入场保留 value-settle；但动态 key 必须去掉，否则每秒重挂载重播动画。
  assert.match(hero, /value-settle/);
  assert.doesNotMatch(hero, /key=\{`\$\{direction\}-\$\{parts\.value\}/);
});

test("public list and login are wrapped in the route ErrorBoundary", () => {
  const app = read("../App.tsx");
  assert.match(app, /<ErrorBoundary[\s\S]{0,160}homePath="\/status"/);
  assert.match(app, /homeLabelKey="errorBoundary\.backStatus"/);
  assert.match(app, /<ErrorBoundary[\s\S]{0,160}homePath="\/login"/);
  assert.match(app, /homeLabelKey="errorBoundary\.backLogin"/);
  assert.match(app, /fullPage/);
  // 公开区路由切换时重置边界，详情页出错后「返回状态页」不会卡在兜底 UI。
  assert.match(app, /<ErrorBoundary[\s\S]{0,160}key=\{pathname\}/);
  // 单卡边界：一张卡抛错只替换那张卡，不整页白屏。
  assert.match(
    statusSource(),
    /<ErrorBoundary key=\{server\.id\} variant="card">/,
  );
});

function statusSource() {
  return read("../pages/Status.tsx");
}

test("public status loads 40 nodes first and appends one page at a time", () => {
  assert.equal(PUBLIC_STATUS_PAGE_SIZE, 40);
  assert.equal(nextPublicStatusVisible(40, 260), 80);
  assert.equal(nextPublicStatusVisible(240, 260), 260);
  assert.equal(nextPublicStatusVisible(260, 260), 260);
  // 不足一页 / 空列表不应凭空画出「加载更多」。
  assert.equal(nextPublicStatusVisible(0, 12), 12);
  assert.equal(nextPublicStatusVisible(0, 0), 0);
  // 脏输入按第一页 / 默认页大小处理。
  assert.equal(nextPublicStatusVisible(Number.NaN, 260), 40);
  assert.equal(nextPublicStatusVisible(-5, 260), 40);
  assert.equal(nextPublicStatusVisible(10, 260, 0), 50);
});
