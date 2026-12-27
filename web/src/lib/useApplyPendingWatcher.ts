/**
 * 写接口返回 `applied=false / apply_pending=true` 后的统一等待入口。
 *
 * 所有写路径 mutation 都通过同一个 provider 状态跟踪等待、失败红框与 30s
 * 超时；页面只负责渲染 `ApplyPendingNotice`，不再各自实现轮询 / toast / 版本
 * 比较。Provider 在 AppShell 中挂一次，因此覆盖所有会返回 apply 字段的页面。
 */
import { createContext, useContext } from "react";
import type {
  ApplyFailureSummary,
  ApplyWatch,
  ApplyProgressPhase,
  ApplyWriteResponseFields,
} from "./applyProgress";
import { ApiError } from "./apiError";
import { applyErrorText } from "./applyErrorText";

export interface ApplyFailureSnapshot {
  version: number;
  /** `ApplyResult.error` 原文；Agent 没给原因时为 null，由展示层兜底。 */
  error: string | null;
  status?: string | null;
  /** 会员写路径 200 + applied=false 时的逐台失败列表（管理员红框展示）。 */
  failures?: ApplyFailureSummary[] | null;
}

export interface ApplyPendingController {
  watch: ApplyWatch | null;
  phase: ApplyProgressPhase | "saved" | null;
  error: string | null;
  failure: ApplyFailureSnapshot | null;
  /** 最近一次写响应里的非致命 warnings；成功但部分内容未下发时展示。 */
  warnings: string[];
  /** 收到写成功响应：pending 时开始等待，已确认时清掉旧提示。 */
  track: (response: unknown, fallbackServerId?: string) => boolean;
  /** 写请求本身返回非 2xx（如 502 apply.failed）时展示原始 apply_error。 */
  trackError: (error: unknown) => void;
  dismiss: () => void;
  /** 只关闭 warnings 提示，不影响应用等待 / 失败状态。 */
  dismissWarnings: () => void;
}

const NOOP_CONTROLLER: ApplyPendingController = {
  watch: null,
  phase: null,
  error: null,
  failure: null,
  warnings: [],
  track: () => false,
  trackError: () => {},
  dismiss: () => {},
  dismissWarnings: () => {},
};

export const ApplyPendingContext =
  createContext<ApplyPendingController | null>(null);

/**
 * 未挂 Provider（单测 / 旧页面）时返回稳定的无操作控制器，不抛错；
 * 应用内由 AppShell 的 `ApplyPendingProvider` 提供真实状态。
 */
export function useApplyPendingWatcher(): ApplyPendingController {
  return useContext(ApplyPendingContext) ?? NOOP_CONTROLLER;
}

/**
 * 502 `apply.failed` 的错误参数里带出原始 `apply_error`（见 write_apply.rs）。
 * 非 apply 错误返回 null，调用方仍走原来的 `errorText` toast。
 */
export function applyFailureFromError(
  error: unknown,
): ApplyFailureSnapshot | null {
  if (!(error instanceof ApiError) || error.code !== "apply.failed") return null;
  const params = error.params ?? {};
  const version =
    typeof params.version === "number" && Number.isFinite(params.version)
      ? params.version
      : 0;
  const raw =
    typeof params.apply_error === "string" && params.apply_error.trim().length > 0
      ? params.apply_error
      : null;
  const status =
    typeof params.status === "string" && params.status.trim().length > 0
      ? params.status
      : null;
  const fallback =
    typeof error.message === "string" && error.message.trim().length > 0
      ? error.message
      : null;
  return {
    version,
    error: applyErrorText(raw ?? fallback) || null,
    status,
  };
}

/** 写请求是否因为应用失败（502 `apply.failed`）而被拒绝——数据其实已保存。 */
export function isApplySavedFailureError(error: unknown): boolean {
  return applyFailureFromError(error) !== null;
}

/** 内联写响应的 apply 字段读取（供测试 / 组件判断用）。 */
export function hasApplyFields(value: unknown): value is ApplyWriteResponseFields {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    "applied" in record ||
    "apply_pending" in record ||
    "config_version" in record
  );
}

/**
 * 包住一个写请求：成功交给 `track`（只有返回 apply 字段的写路径才会开始
 * 等待），502 apply 失败交给 `trackError` 展示原始 apply_error，然后原样
 * 返回结果 / 重新抛出错误。mutation 的资源解包保持不变，不扩散到页面。
 */
export async function trackApplyRequest<T>(
  watcher: ApplyPendingController,
  request: () => Promise<T>,
  fallbackServerId?: string,
): Promise<T> {
  try {
    const result = await request();
    watcher.track(result, fallbackServerId);
    return result;
  } catch (error) {
    watcher.trackError(error);
    throw error;
  }
}
