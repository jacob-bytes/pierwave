/**
 * 会员端三个只读数字的纯逻辑：套餐限速、按节点状态、按节点用量。
 *
 * 不依赖 React / DOM / i18n，`node --test` 可以直接 import；组件只负责把
 * 这里算出的语义映射成当前语言的文案。
 *
 * 口径（与后端契约一致，见 docs/MEMBER-NODE-INSIGHTS.md）：
 * - `speed_limit_kbps`：`null` / `0` / 非法值都表示不限；正数是 kbps 档位。
 *   它是 Xray `bufferSize` 换算出的**近似**限速，展示成 Mbps / Gbps。
 * - `online`：只认严格布尔值；缺失 / 脏值按「状态未知」处理，绝不猜在线。
 * - `latency_ms` / `uptime_24h`：`has_data = false` 时一律没有数据（显示 `—`），
 *   不把缺失补成 0；`uptime_24h` 后端已给百分比（0..100，一位小数）。
 * - 按节点用量：后端按 `bytes` 降序返回，`share` 是 0..1；前端只取 Top 5，
 *   并在 `share` 缺失时用 `bytes / 总量` 兜底。
 */

import type { MeNodeStatusItem, MeNodeUsageItem } from "@/lib/api";

/** 按节点用量卡片固定展示的条数。 */
export const NODE_USAGE_TOP = 5;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 最多一位小数，去掉无意义的 `.0`（`2.0 → 2`，`1.5 → 1.5`）。 */
function trimOneDecimal(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * 套餐限速档位 → 展示字符串（`"2 Mbps"` / `"1.5 Gbps"`）。
 *
 * 返回 `null` 表示**不限速**：`null` / `undefined`（旧后端 / 未配置）、
 * `0`（显式不限）、负数与 NaN 都归到这一档。展示用 2 位有效档位（Mbps 或
 * Gbps），2048 kbps 会显示为 `2 Mbps`，因为后端本身只承诺近似限速。
 *
 * 小于 1 Mbps 时保留最多 3 位小数（后端单位是 kbps）：1 kbps 显示
 * `0.001 Mbps`，而不是按 1 位小数四舍五入成 `0 Mbps`——把「有限速」写成
 * 「0 Mbps」与 `data-limited` 自相矛盾。
 */
export function formatSpeedLimit(
  kbps: number | null | undefined,
): string | null {
  if (!isFiniteNumber(kbps) || kbps <= 0) return null;
  const gbps = kbps >= 1_000_000;
  const value = kbps / (gbps ? 1_000_000 : 1_000);
  if (gbps) return `${trimOneDecimal(value)} Gbps`;
  const rounded = trimOneDecimal(value);
  if (rounded !== "0") return `${rounded} Mbps`;
  // 正数被四舍五入成 0 时改用 kbps 精度，避免「限速 0 Mbps」。
  return `${Math.round(value * 1_000) / 1_000} Mbps`;
}

/** 节点状态点的语义色档；复用 `lib/serverStatusDot` 的 tone 定义。 */
export const NODE_ONLINE_TONES = ["online", "offline", "unknown"] as const;
export type NodeOnlineTone = (typeof NODE_ONLINE_TONES)[number];

/** 严格布尔才下结论；缺失 / 脏值 → `unknown`，不猜在线。 */
export function nodeOnlineTone(online: unknown): NodeOnlineTone {
  if (online === true) return "online";
  if (online === false) return "offline";
  return "unknown";
}

/** 延迟：非负有限数才认；其它（null / 负 / NaN）都表示没有数据。 */
export function nodeLatencyMs(value: unknown): number | null {
  return isFiniteNumber(value) && value >= 0 ? value : null;
}

/** 可用率：只接受 0..100 的有限数；越界 / 缺失都表示没有数据。 */
export function nodeUptimePercent(value: unknown): number | null {
  return isFiniteNumber(value) && value >= 0 && value <= 100 ? value : null;
}

/** 磁贴状态行的一行视图；`statusKey = null` 时显示 `—`。 */
export interface NodeStatusView {
  tone: NodeOnlineTone;
  /** `online` / `offline` / `null`（未知或无数据）。 */
  statusKey: "online" | "offline" | null;
  latencyMs: number | null;
  uptimePercent: number | null;
}

/**
 * 把一条 `/me/node-status` 记录折成状态行视图。
 *
 * `item` 缺失（旧后端 404、节点不在状态列表里）时整行回到 `unknown` + `—`。
 * `has_data === false` 时即使字段里残留了旧数字也不展示——后端的语义是
 * 「这个窗口没有采样」，不是「采样值是 0」。
 */
export function nodeStatusView(
  item: MeNodeStatusItem | null | undefined,
): NodeStatusView {
  if (!item) {
    return {
      tone: "unknown",
      statusKey: null,
      latencyMs: null,
      uptimePercent: null,
    };
  }
  const hasData = item.has_data !== false;
  return {
    tone: nodeOnlineTone(item.online),
    statusKey:
      item.online === true ? "online" : item.online === false ? "offline" : null,
    latencyMs: hasData ? nodeLatencyMs(item.latency_ms) : null,
    uptimePercent: hasData ? nodeUptimePercent(item.uptime_24h) : null,
  };
}

/** 延迟文案：整数毫秒；没有数据时 `—`。 */
export function formatLatency(value: unknown): string {
  const ms = nodeLatencyMs(value);
  return ms === null ? "—" : `${Math.round(ms)} ms`;
}

/** 可用率文案：最多一位小数 + `%`；没有数据时 `—`。 */
export function formatUptime(value: unknown): string {
  const percent = nodeUptimePercent(value);
  return percent === null ? "—" : `${trimOneDecimal(percent)}%`;
}

export interface NodeStatusSummary {
  total: number;
  online: number;
  /** 在线且有延迟采样的节点平均值，四舍五入到整毫秒；一个都没有时 `null`。 */
  averageLatencyMs: number | null;
}

/**
 * 页首 / 磁贴顶部的汇总：`在线 8 / 12 · 在线节点 24h 平均 55 ms`。
 *
 * 平均延迟只统计**在线且有 24h 采样**的节点：离线节点即使 24h 窗口里有
 * 历史采样也不计入（需求口径），`has_data = false` 或 `latency_ms = null`
 * 同样不参与，也不按 0 计入，避免把「没有采样」算成一个漂亮的低延迟。
 */
export function nodeStatusSummary(
  items: readonly MeNodeStatusItem[],
): NodeStatusSummary {
  let online = 0;
  let latencySum = 0;
  let latencyCount = 0;
  for (const item of items) {
    if (item.online === true) online += 1;
    const view = nodeStatusView(item);
    if (item.online === true && view.latencyMs !== null) {
      latencySum += view.latencyMs;
      latencyCount += 1;
    }
  }
  return {
    total: items.length,
    online,
    averageLatencyMs:
      latencyCount === 0 ? null : Math.round(latencySum / latencyCount),
  };
}

/** 状态列表 → `node_id` 索引；磁贴按 id 查自己的状态。 */
export function nodeStatusById(
  items: readonly MeNodeStatusItem[] | null | undefined,
): Map<string, MeNodeStatusItem> {
  const map = new Map<string, MeNodeStatusItem>();
  for (const item of items ?? []) {
    if (typeof item.node_id === "string" && item.node_id !== "") {
      map.set(item.node_id, item);
    }
  }
  return map;
}

/** 行的计费字节：非负有限数才认；脏数据按 `null` 处理。 */
export function nodeUsageBytes(item: MeNodeUsageItem): number | null {
  return isFiniteNumber(item.bytes) && item.bytes >= 0 ? item.bytes : null;
}

/**
 * 按 `bytes` 降序取 Top N（默认 5）。
 *
 * 后端已排好序，这里再排一次是为了防御；同值时保持后端顺序（稳定排序），
 * 不因为一次前端重排让同名节点的顺序跳动。负数 / 脏 `bytes` 排到最后。
 */
export function topNodeUsage(
  items: readonly MeNodeUsageItem[] | null | undefined,
  limit = NODE_USAGE_TOP,
): MeNodeUsageItem[] {
  if (!items || items.length === 0 || limit <= 0) return [];
  return [...items]
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const left = nodeUsageBytes(a.item) ?? -1;
      const right = nodeUsageBytes(b.item) ?? -1;
      if (right !== left) return right - left;
      return a.index - b.index;
    })
    .slice(0, Math.floor(limit))
    .map((entry) => entry.item);
}

/**
 * 占比条百分比（0..100，未取整）。
 *
 * 优先用后端 `share`（分母是本次返回的全部节点用量）；`share` 缺失 /
 * 越界时用 `bytes / totalBytes` 兜底，两者都没有数据就返回 0。
 */
export function nodeUsageSharePercent(
  item: Pick<MeNodeUsageItem, "share" | "bytes">,
  totalBytes: number,
): number {
  let ratio: number;
  if (isFiniteNumber(item.share) && item.share >= 0) {
    ratio = item.share;
  } else {
    const bytes = isFiniteNumber(item.bytes) && item.bytes >= 0 ? item.bytes : 0;
    ratio = isFiniteNumber(totalBytes) && totalBytes > 0 ? bytes / totalBytes : 0;
  }
  return Math.min(100, Math.max(0, ratio * 100));
}

/** 卡片里的节点名：已删除的节点显示当前语言的「已删除」。 */
export function nodeUsageName(
  item: Pick<MeNodeUsageItem, "node_deleted" | "node_name">,
  deletedLabel: string,
): string {
  if (item.node_deleted) return deletedLabel;
  const name = item.node_name?.trim();
  return name ? name : "—";
}

/**
 * 该节点是否已不在当前套餐覆盖范围内。
 *
 * 只认严格 `false`：字段缺失（旧后端）或 `true` 都表示仍然覆盖。这个标记
 * 只影响徽章，不改变历史用量与占比的展示。
 */
export function nodeUsageOutOfScope(
  item: Pick<MeNodeUsageItem, "in_scope">,
): boolean {
  return item.in_scope === false;
}

/** 一行的展示状态；删除优先于失效，保证一行最多一个状态标记。 */
export type NodeUsageState = "active" | "out" | "deleted";

/**
 * 把 `node_deleted` / `in_scope` 折成一个状态。
 *
 * 后端对被删除的节点同时给 `node_deleted = true` 与 `in_scope = false`，
 * 两者语义重复。这里固定「已删除」优先：只有节点还在、但当前套餐不再覆盖
 * 时才显示「已失效」。
 */
export function nodeUsageState(
  item: Pick<MeNodeUsageItem, "node_deleted" | "in_scope">,
): NodeUsageState {
  if (item.node_deleted === true) return "deleted";
  if (item.in_scope === false) return "out";
  return "active";
}
