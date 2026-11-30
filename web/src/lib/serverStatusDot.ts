import type { ChainTemplate, MeForwardServer } from "@/lib/api";

/**
 * 「新建转发 / 新建转发链」下拉里的服务器在线状态。
 *
 * 契约（新后端，缺字段时降级为「状态未知」）：
 * - `MeForwardServer.online?: boolean`
 * - `ChainTemplate.online_servers?: number` + `ChainTemplate.total_servers?: number`
 *
 * 这里只算状态与文案键，颜色 / 呼吸在 `STATUS_TONE_META` 里集中声明，
 * 组件不再各自拼 class；纯函数没有 React / DOM / i18n 依赖，`node:test`
 * 可以直接覆盖边界。
 *
 * 状态点从不只靠颜色：调用方必须把 `labelKey` 放进无障碍名称（`aria-label`
 * 或 `sr-only`），并给选项挂 `titleKey` 作悬停说明。
 */

export const STATUS_TONES = ["online", "partial", "offline", "unknown"] as const;
export type StatusTone = (typeof STATUS_TONES)[number];

export interface StatusToneMeta {
  /** 状态点填充色；只用既有语义 token，不新增色相。 */
  dotClass: string;
  /** 是否呼吸。只有「当前在线」的绿点呼吸，其余静止。 */
  breathe: boolean;
}

export const STATUS_TONE_META: Record<StatusTone, StatusToneMeta> = {
  online: { dotClass: "bg-success-fill", breathe: true },
  partial: { dotClass: "bg-warning-fill", breathe: false },
  offline: { dotClass: "bg-destructive-fill", breathe: false },
  unknown: { dotClass: "bg-muted-foreground/40", breathe: false },
};

/** 文案插值参数：服务器数量（type 而非 interface，才能直接传给 t 的插值参数）。 */
export type StatusCounts = {
  online: number;
  total: number;
};

export interface ServerStatus {
  tone: StatusTone;
  /** 状态点的无障碍名称（`role="img"` 的 aria-label / `sr-only`）。 */
  labelKey: string;
  /** 悬停说明（选项 `title`），需要 `titleValues` 插值。 */
  titleKey: string;
  titleValues?: StatusCounts;
  /**
   * 选项右侧的可见小字；只有链模板有（转发选项保持单行名称）。
   * 缺失表示该入口不显示小字。
   */
  summaryKey?: string;
  summaryValues?: StatusCounts;
}

const FORWARD_UNKNOWN: ServerStatus = {
  tone: "unknown",
  labelKey: "me.forwards.serverStatus.unknown",
  titleKey: "me.forwards.serverStatus.unknownHint",
};

/**
 * 单台转发服务器的状态：严格 `true` / `false` 才下结论。
 *
 * 旧后端不返回 `online`（`undefined`）、或返回 `null` / 非布尔脏值时一律
 * 当作「状态未知」，不猜在线。
 */
export function forwardServerStatus(
  server: Pick<MeForwardServer, "online">,
): ServerStatus {
  if (server.online === true) {
    return {
      tone: "online",
      labelKey: "me.forwards.serverStatus.online",
      titleKey: "me.forwards.serverStatus.onlineHint",
    };
  }
  if (server.online === false) {
    return {
      tone: "offline",
      labelKey: "me.forwards.serverStatus.offline",
      titleKey: "me.forwards.serverStatus.offlineHint",
    };
  }
  return FORWARD_UNKNOWN;
}

/** 非负整数才认；缺失 / 负数 / 小数 / NaN 都当没有数据。 */
function serverCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return null;
  }
  return value;
}

const CHAIN_UNKNOWN: ServerStatus = {
  tone: "unknown",
  labelKey: "me.chains.statusDot.unknown",
  titleKey: "me.chains.statusDot.unknownHint",
  summaryKey: "me.chains.statusDot.unknown",
};

/**
 * 链模板的在线状态。
 *
 * - 两个计数都缺失 → 灰「状态未知」（旧后端降级）；
 * - `online === total` 且 `total > 0` → 绿，`total` 台全部在线；
 * - `online > 0` → 琥珀，`online/total` 台在线；
 * - `online === 0` → 红，全部离线；
 * - `total === 0` → 灰：模板没有任何服务器，「全部离线」会误导。
 *
 * `online > total`（脏数据）按全部在线处理，并把 `online` 收敛到 `total`，
 * 不让 UI 出现 `4/3 在线`。
 */
export function chainTemplateStatus(
  template: Pick<ChainTemplate, "online_servers" | "total_servers">,
): ServerStatus {
  const total = serverCount(template.total_servers);
  const onlineRaw = serverCount(template.online_servers);
  if (total === null || onlineRaw === null || total === 0) {
    return CHAIN_UNKNOWN;
  }
  const online = Math.min(onlineRaw, total);
  const values: StatusCounts = { online, total };
  if (online === total) {
    return {
      tone: "online",
      labelKey: "me.chains.statusDot.allOnline",
      titleKey: "me.chains.statusDot.allOnlineHint",
      titleValues: values,
      summaryKey: "me.chains.statusDot.summary",
      summaryValues: values,
    };
  }
  if (online > 0) {
    return {
      tone: "partial",
      labelKey: "me.chains.statusDot.partial",
      titleKey: "me.chains.statusDot.partialHint",
      titleValues: values,
      summaryKey: "me.chains.statusDot.summary",
      summaryValues: values,
    };
  }
  return {
    tone: "offline",
    labelKey: "me.chains.statusDot.allOffline",
    titleKey: "me.chains.statusDot.allOfflineHint",
    titleValues: values,
    summaryKey: "me.chains.statusDot.summary",
    summaryValues: values,
  };
}
