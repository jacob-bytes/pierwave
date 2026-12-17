/**
 * `applied=false, apply_pending=true` 之后的等待逻辑。
 *
 * 写请求超时只代表「主控还没等到 Agent 的 ApplyResult」，不是终态。页面必须
 * 继续轮询服务器列表，直到该版本成功 / 失败，或等待超过前端上限明确显示超时。
 * 这里只放纯函数，便于 node:test 覆盖版本比较与超时边界。
 */

export const APPLY_POLL_INTERVAL_MS = 1500;
/** 写请求已经等过主控的 ACK 超时；这里再给后台重试留一个明确的上限。 */
export const APPLY_FOLLOW_TIMEOUT_MS = 30_000;

export interface ApplyWatch {
  version: number;
  startedAt: number;
}

export interface ApplyProgressServerFields {
  apply_version?: number | null;
  apply_status?: string | null;
  apply_error?: string | null;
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
  return typeof error === "string" && error.trim().length > 0 ? error : null;
}
