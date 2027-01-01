/**
 * 概览页顶部四张 KPI 卡的跳转目标与状态色。
 *
 * 跳转分两类：
 * - `?view=...` 是**相对搜索串**：留在概览页，只切换下方视图 / 筛选；
 * - `/...` 是**绝对路径**：离开概览页（异常服务器列表、用户列表）。
 *
 * 状态色只服务于卡里的异常计数：暗色下右上角图标块同步使用 destructive /
 * warning；亮色下图标块统一保持中性 muted，把彩色留给数字和异常提示，避免
 * 四张白卡上出现过多高饱和色块（参考主题的白蓝卡片语言）。这里不碰 React /
 * DOM / i18n，方便 `node:test` 直接覆盖边界。
 */

/** KPI 卡的异常语义色；`neutral` 对应全站 muted。 */
export type KpiTone = "neutral" | "warning" | "destructive";

const KPI_TONE_TEXT_CLASS: Record<KpiTone, string> = {
  neutral: "text-muted-foreground",
  warning: "text-warning",
  destructive: "text-destructive",
};

const KPI_TONE_ICON_CLASS: Record<KpiTone, string> = {
  neutral: "bg-muted text-muted-foreground",
  warning: "bg-muted text-muted-foreground dark:bg-warning/10 dark:text-warning",
  destructive:
    "bg-muted text-muted-foreground dark:bg-destructive/10 dark:text-destructive",
};

/** 异常数字的语义色；0 值走 neutral，保持灰色。 */
export function kpiToneTextClass(tone: KpiTone): string {
  return KPI_TONE_TEXT_CLASS[tone];
}

/** 图标块的语义色；无异常时是中性 muted 背景。 */
export function kpiToneIconClass(tone: KpiTone): string {
  return KPI_TONE_ICON_CLASS[tone];
}

/**
 * 把概览当前的 `?servers=` 范围带到 KPI 目标链接上。
 *
 * `scope` 是 `?servers=` 的原始参数值（可能为空串 = 明确空选）；`null` /
 * `undefined` 表示当前是全选、链接保持干净。保留 `servers` 后，从筛选过的
 * 概览点 KPI 不会悄悄跳回全站口径。
 */
export function withOverviewScope(
  link: string,
  scope: string | null | undefined,
): string {
  if (scope === null || scope === undefined) return link;
  const separator = link.includes("?") ? "&" : "?";
  return `${link}${separator}servers=${encodeURIComponent(scope)}`;
}

/**
 * 「在线服务器」卡：
 * - 有离线 → 去服务器列表并只看异常（`/servers?only=abnormal`，该口径是
 *   「离线或 Xray 停止」，所以离线服务器一定会被筛出来）；
 * - 全部在线 → 留在概览的服务器状态视图。
 * 传入 `scope` 时保留概览的服务器范围：服务器列表按同一范围过滤，概览内
 * 视图则带着 `servers` 继续显示同一批服务器。
 */
export function onlineServersKpiLink(
  offline: number,
  scope?: string | null,
): string {
  return withOverviewScope(
    offline > 0 ? "/servers?only=abnormal" : "?view=server",
    scope,
  );
}

/** 「在线服务器」卡的状态色：只有离线数 > 0 才是错误色。 */
export function onlineServersKpiTone(offline: number): KpiTone {
  return offline > 0 ? "destructive" : "neutral";
}

/**
 * 「转发链」卡：阻断优先于降级，两者都为 0 时只打开转发链列表。
 * 用 `section=chains` 明确落在「转发链」子页，避免默认子页变化后跳到别处。
 */
export function forwardChainsKpiLink(
  blocked: number,
  degraded: number,
  scope?: string | null,
): string {
  if (blocked > 0) {
    return withOverviewScope("?view=chain&section=chains&status=blocked", scope);
  }
  if (degraded > 0) {
    return withOverviewScope("?view=chain&section=chains&status=degraded", scope);
  }
  return withOverviewScope("?view=chain&section=chains", scope);
}

/** 「转发链」卡的状态色：阻断 destructive，仅降级 warning，都为 0 中性。 */
export function forwardChainsKpiTone(
  blocked: number,
  degraded: number,
): KpiTone {
  if (blocked > 0) return "destructive";
  if (degraded > 0) return "warning";
  return "neutral";
}

/** 「今日流量」卡：切到概览的流量视图。 */
export function todayTrafficKpiLink(scope?: string | null): string {
  return withOverviewScope("?view=traffic", scope);
}

/** 「用户与套餐」卡：这是全局口径，直接去用户列表。 */
export function usersKpiLink(): string {
  return "/users";
}

/**
 * 把成功刷新的时间戳格式化成 24 小时制 `HH:MM`。
 *
 * - `updatedAt` 为 0 / 非法值（还没有成功刷新）时返回 `—`；
 * - `timeZone` 只给测试用，页面始终用浏览器本地时区；
 * - 固定 `hourCycle: "h23"`，不跟着语言在 12 / 24 小时制之间跳。
 */
export function formatUpdatedClock(
  updatedAt: number,
  locale = "en-GB",
  timeZone?: string,
): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return "—";
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(new Date(updatedAt));
}
