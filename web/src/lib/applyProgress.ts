/**
 * `applied=false, apply_pending=true` 之后的等待逻辑。
 *
 * 写请求超时只代表「主控还没等到 Agent 的 ApplyResult」，不是终态。页面必须
 * 继续轮询服务器列表，直到该版本成功 / 失败，或等待超过前端上限明确显示超时。
 * 这里只放纯函数，便于 node:test 覆盖版本比较与超时边界。
 */

import { applyErrorText } from "./applyErrorText.ts";

export const APPLY_POLL_INTERVAL_MS = 1500;
/** 写请求已经等过主控的 ACK 超时；这里再给后台重试留一个明确的上限。 */
export const APPLY_FOLLOW_TIMEOUT_MS = 30_000;

export interface ApplyWatch {
  /** 兼容单服务器等待：未给 targets 时用这一个版本。 */
  version: number;
  startedAt: number;
  /** 多服务器写路径（会员资格 / 链）逐台跟踪的目标。 */
  targets?: ApplyWatchTarget[];
  /**
   * 写响应明确说本次下发时没有在线 Agent（`delivered === 0`）。等待提示要
   * 如实说明「Agent 不在线，上线后自动下发」，不能装作已下发成功。
   */
  offline?: boolean;
  /**
   * 会员没有 `GET /servers` 权限，不能轮询服务器状态：保存后只显示中性
   * 「已保存，Agent 上线后自动生效」提示，不进入 30 秒超时 / 红框。
   */
  passive?: boolean;
}

/** 一台服务器要等待到的目标配置版本。 */
export interface ApplyWatchTarget {
  serverId: string;
  version: number;
}

export interface ApplyProgressServerFields {
  id?: string;
  apply_version?: number | null;
  apply_status?: string | null;
  apply_error?: string | null;
}

/** 写接口成功响应里与 apply 相关的字段（旧后端可全部缺失）。 */
export interface ApplyWriteResponseFields {
  applied?: boolean | null;
  apply_pending?: boolean | null;
  apply_status?: string | null;
  apply_error?: string | null;
  config_version?: number | null;
  /** 本次实际投递到的 Agent 订阅者数；0 表示 Agent 不在线。 */
  delivered?: number | null;
  /**
   * 写响应里的非致命警告（例如配置已保存，但部分转发 / 链因额度或模板
   * 被跳过未下发）。旧后端可能没有该字段；旧字段 `warnings` 可能是 null。
   */
  warnings?: string[] | null;
  apply_targets?:
    | {
        server_id?: string | null;
        config_version?: number | null;
        apply_status?: string | null;
        apply_error?: string | null;
      }[]
    | null;
  /** 会员写路径写库成功但 apply 失败时的逐台失败列表（200 + applied=false）。 */
  apply_failures?: ApplyFailureEntry[] | null;
}

export interface ApplyFailureEntry {
  server_id?: string | null;
  server_name?: string | null;
  config_version?: number | null;
  apply_status?: string | null;
  apply_error?: string | null;
}

/**
 * 读取写响应里的 `warnings`：只保留非空字符串并去重，保持服务端顺序。
 * 缺失 / 非数组 / 非法元素都不会抛错，旧后端返回空数组。
 */
export function applyWarningsFromResponse(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  const fields = value as ApplyWriteResponseFields;
  if (!Array.isArray(fields.warnings)) return [];
  const seen = new Set<string>();
  const warnings: string[] = [];
  for (const item of fields.warnings) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    warnings.push(trimmed);
  }
  return warnings;
}

/** 归一化后的失败服务器条目（管理员失败列表 / 红框用）。 */
export interface ApplyFailureSummary {
  serverId: string;
  serverName: string | null;
  version: number | null;
  status: string | null;
  error: string;
}

/**
 * 读取写响应里的 `apply_failures`：每台失败服务器的名字 / 版本 / 状态 / 原始
 * 错误。空列表或旧后端缺字段返回 []。
 */
export function applyFailuresFromResponse(value: unknown): ApplyFailureSummary[] {
  if (typeof value !== "object" || value === null) return [];
  const fields = value as ApplyWriteResponseFields;
  if (!Array.isArray(fields.apply_failures)) return [];
  const failures: ApplyFailureSummary[] = [];
  for (const item of fields.apply_failures) {
    if (!item || typeof item !== "object") continue;
    const serverId =
      typeof item.server_id === "string" ? item.server_id : "";
    const error =
      typeof item.apply_error === "string" && item.apply_error.trim().length > 0
        ? applyErrorText(item.apply_error)
        : "";
    if (!serverId && !error) continue;
    failures.push({
      serverId,
      serverName:
        typeof item.server_name === "string" && item.server_name.trim().length > 0
          ? item.server_name
          : null,
      version: finiteVersion(item.config_version),
      status:
        typeof item.apply_status === "string" && item.apply_status.trim().length > 0
          ? item.apply_status
          : null,
      error,
    });
  }
  return failures;
}

function finiteVersion(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/**
 * 写接口是否明确告诉我们「还没被 Agent 确认」。
 *
 * 旧后端完全不返回这些字段 → false，页面保持旧行为（不轮询、不误报）。
 */
export function isApplyPendingResponse(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const response = value as ApplyWriteResponseFields;
  return response.apply_pending === true || response.applied === false;
}

/** 成功但已确认（applied=true）的写响应。 */
export function isApplyConfirmedResponse(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const response = value as ApplyWriteResponseFields;
  return response.applied === true && response.apply_pending !== true;
}

/**
 * 写响应是否明确说明「Agent 不在线，处于等待确认」。
 *
 * 只有新后端同时给出 pending 语义与 `delivered: 0` 时才成立；旧后端缺字段
 * 不能据此推断 Agent 离线。
 */
export function isApplyOfflineResponse(value: unknown): boolean {
  if (!isApplyPendingResponse(value)) return false;
  const response = value as ApplyWriteResponseFields;
  return response.delivered === 0;
}

export interface ApplyInlineFailure {
  version: number;
  error: string | null;
  status: string | null;
}

/**
 * 200 写响应里已经带回的失败结论（`applied=false` + `apply_status=failed` /
 * `partial` + `apply_error`）。用于手动应用等不是 `apply_failures` 数组形状的
 * 单服务器响应：不必等下一次轮询就能立刻显示原始错误。
 */
export function applyInlineFailureFromResponse(
  value: unknown,
): ApplyInlineFailure | null {
  if (typeof value !== "object" || value === null) return null;
  const response = value as ApplyWriteResponseFields;
  if (response.apply_pending === true) return null;
  const status =
    typeof response.apply_status === "string" && response.apply_status.length > 0
      ? response.apply_status
      : null;
  if (status !== "failed" && status !== "partial") return null;
  const rawError =
    typeof response.apply_error === "string" &&
    response.apply_error.trim().length > 0
      ? applyErrorText(response.apply_error)
      : null;
  return {
    version: finiteVersion(response.config_version) ?? 0,
    error: rawError,
    status,
  };
}

/**
 * 从写响应里取出要跟踪的 (server_id, version) 目标列表。
 *
 * 新后端在所有写响应里带 `apply_targets`（多服务器写路径每台一项，版本
 * 可能各不相同）；旧后端 / 单服务器路径退回 `config_version` + 调用方给的
 * `fallbackServerId`。拿不到目标时返回空数组（由调用方决定不阻塞页面）。
 */
export function applyWatchTargetsFromResponse(
  response: unknown,
  fallbackServerId?: string,
): ApplyWatchTarget[] {
  if (typeof response !== "object" || response === null) return [];
  const fields = response as ApplyWriteResponseFields;
  const targets: ApplyWatchTarget[] = [];
  const seen = new Set<string>();
  if (Array.isArray(fields.apply_targets)) {
    for (const item of fields.apply_targets) {
      if (!item || typeof item !== "object") continue;
      const serverId = typeof item.server_id === "string" ? item.server_id : "";
      const version = finiteVersion(item.config_version);
      if (!serverId || version === null || seen.has(serverId)) continue;
      seen.add(serverId);
      targets.push({ serverId, version });
    }
  }
  if (targets.length > 0) return targets;
  const version = finiteVersion(fields.config_version);
  if (fallbackServerId && version !== null) {
    return [{ serverId: fallbackServerId, version }];
  }
  return [];
}

/**
 * 判断一个等待会话的当前相位（多服务器版本）。
 *
 * 任一台 `failed` / `partial` 就立刻失败并带出第一个原始 `apply_error`；
 * 所有目标都 `ok` 才算成功；否则到达 30 秒上限为 `timeout`。
 */
export function applyWatchTargetsPhase(
  watch: ApplyWatch,
  servers: readonly ApplyProgressServerFields[] | null | undefined,
  now: number,
): ApplyProgressPhase {
  const targets =
    watch.targets && watch.targets.length > 0
      ? watch.targets
      : [{ serverId: "", version: watch.version }];
  const list = servers ?? [];
  let allOk = true;
  for (const target of targets) {
    const server = target.serverId
      ? list.find((item) => item.id === target.serverId)
      : list.length === 1
        ? list[0]
        : undefined;
    const conclusion = applyConclusion(server, target.version);
    if (conclusion === "failed") return "failed";
    if (conclusion !== "ok") allOk = false;
  }
  if (allOk) return "ok";
  return now - watch.startedAt >= APPLY_FOLLOW_TIMEOUT_MS ? "timeout" : "pending";
}

/** 多服务器等待失败时的第一个非空 `apply_error` 原文（找不到时 null）。 */
export function applyWatchTargetsError(
  watch: ApplyWatch,
  servers: readonly ApplyProgressServerFields[] | null | undefined,
): string | null {
  const targets =
    watch.targets && watch.targets.length > 0
      ? watch.targets
      : [{ serverId: "", version: watch.version }];
  const list = servers ?? [];
  for (const target of targets) {
    const server = target.serverId
      ? list.find((item) => item.id === target.serverId)
      : list.length === 1
        ? list[0]
        : undefined;
    if (applyConclusion(server, target.version) !== "failed") continue;
    const error = applyProgressError(server);
    if (error) return error;
  }
  return null;
}

export type ApplyConclusion = "pending" | "ok" | "failed";
export type ApplyProgressPhase = ApplyConclusion | "timeout";

/**
 * 只看「这个版本有没有结论」：Agent 可能因自动重试 bump 到更高版本，
 * 所以 `apply_version >= version` 就算该版本已有结果。
 */
export function applyConclusion(
  server: ApplyProgressServerFields | null | undefined,
  version: number,
): ApplyConclusion {
  if (!server) return "pending";
  const applied =
    typeof server.apply_version === "number" && Number.isFinite(server.apply_version)
      ? server.apply_version
      : null;
  if (applied === null || applied < version) return "pending";
  if (server.apply_status === "failed" || server.apply_status === "partial") {
    return "failed";
  }
  if (server.apply_status === "ok") return "ok";
  return "pending";
}

export function applyWatchPhase(
  watch: ApplyWatch,
  server: ApplyProgressServerFields | null | undefined,
  now: number,
): ApplyProgressPhase {
  const conclusion = applyConclusion(server, watch.version);
  if (conclusion !== "pending") return conclusion;
  return now - watch.startedAt >= APPLY_FOLLOW_TIMEOUT_MS ? "timeout" : "pending";
}

export function applyProgressError(
  server: ApplyProgressServerFields | null | undefined,
): string | null {
  const error = server?.apply_error;
  return typeof error === "string" && error.trim().length > 0
    ? applyErrorText(error)
    : null;
}
