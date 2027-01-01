/**
 * P4：Agent 自升级的前端纯逻辑，见 docs/PLAN.md「P4：Agent 自升级」。
 *
 * 版本号统一按「去掉前导 v、忽略大小写」比较：Agent 心跳里的 `agent_version`
 * 可能写成 `0.2.0`，而目标版本来自输入框或主控，可能写成 `v0.2.0`；
 * 不做归一化会把它误判成「还有一个待升级版本」，导致列表一直轮询。
 */

export type AgentUpgradeStatus =
  | "pending"
  | "succeeded"
  | "failed"
  | "cancelled";

export type AgentUpgradeStatusView =
  | AgentUpgradeStatus
  | "stabilizing"
  | "unknown";

/** 可参与「是否有待升级目标」判断的最小服务器结构。 */
export interface AgentVersionSource {
  agent_version: string | null;
  agent_target_version?: string | null;
}

/** 待升级行的失败信息字段（NEW-5）；旧后端不返回时按「无错误」处理。 */
export interface AgentUpgradeFailureSource extends AgentVersionSource {
  agent_upgrade_error?: string | null;
  agent_upgrade_phase?: string | null;
}

/** 归一化版本号用于比较；空值返回空串。 */
export function normalizeAgentVersion(
  version: string | null | undefined,
): string {
  return (version ?? "").trim().replace(/^v/i, "").toLowerCase();
}

/** 展示用版本号：空值返回空串，缺少前导 `v` 时补上。 */
export function displayAgentVersion(
  version: string | null | undefined,
): string {
  const trimmed = (version ?? "").trim();
  if (!trimmed) return "";
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`;
}

/**
 * 是否存在「已下发但尚未收敛」的目标版本。
 *
 * 只比较归一化后的版本号：`agent_target_version` 为空、或与当前版本相同，
 * 都表示没有待执行的升级。后端暂时没下发新字段时也能安全返回 false。
 */
export function hasPendingAgentUpgrade(server: AgentVersionSource): boolean {
  const target = normalizeAgentVersion(server.agent_target_version);
  if (!target) return false;
  return target !== normalizeAgentVersion(server.agent_version);
}

/**
 * 待升级行最近一次升级失败的错误原文。
 *
 * 只在该服务器确实有待升级目标时返回：升级取消 / 成功后遗留的错误字段不能
 * 继续显示。空串、空白或旧后端缺字段都表示「没有可展示的失败」。
 */
export function pendingAgentUpgradeError(
  server: AgentUpgradeFailureSource,
): string {
  if (!hasPendingAgentUpgrade(server)) return "";
  return (server.agent_upgrade_error ?? "").trim();
}

/**
 * 压缩错误里的换行与连续空白，并截断到 `maxLength`（默认 120 字符），
 * 供行内徽标 / 弹窗摘要使用；完整错误放在 title 或升级记录里。
 */
export function summarizeAgentUpgradeError(
  error: string,
  maxLength = 120,
): string {
  const compact = error.trim().replace(/\s+/g, " ");
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, Math.max(1, maxLength - 1))}…`;
}

/** 后端未来新增状态时不要让列表崩掉，统一落到 unknown。 */
export function normalizeAgentUpgradeStatus(
  status: string,
): AgentUpgradeStatusView {
  if (
    status === "pending" ||
    status === "succeeded" ||
    status === "failed" ||
    status === "cancelled"
  ) {
    return status;
  }
  return "unknown";
}

/** 升级记录的最小状态字段（后端列表同时返回 confirmed_at 与派生 phase）。 */
export interface AgentUpgradePhaseSource {
  status: string;
  confirmed_at?: number | null;
  phase?: string | null;
}

/**
 * 升级记录的展示阶段：把「已下发等 Ack」「已 Ack 但稳定窗口未满」「已成功」
 * 区分开。旧后端没有 phase/confirmed_at 时退回原始 status（安全兼容）。
 */
export function agentUpgradeStatusView(
  upgrade: AgentUpgradePhaseSource,
): AgentUpgradeStatusView {
  const status = normalizeAgentUpgradeStatus(upgrade.status);
  if (status === "pending") {
    if (upgrade.phase === "stabilizing" || upgrade.confirmed_at != null) {
      return "stabilizing";
    }
  }
  return status;
}
