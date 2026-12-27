import { hasPendingAgentUpgrade } from "./agentUpgrade.ts";

/**
 * 管理端服务器列表 / 概览的自动刷新节奏（纯逻辑，便于 `node:test` 覆盖）。
 *
 * 背景：全局 `refetchOnWindowFocus: false`，管理员首次接入后停在 `/servers`
 * 或概览页等待 Agent 上线时，如果列表不轮询，「等待上线」永远不会变成在线。
 * 这里统一规定：
 * - 有离线 / 从未上线（新建后等待首次心跳）的服务器：短轮询（5 秒）；
 * - 全部在线且没有在途升级：15 秒常规轮询，足够看到 Agent 掉线 / 恢复；
 * - 有「已下发未收敛」的 Agent 升级：沿用 15 秒（与升级历史一致）；
 * - `poll: false` 时退回旧行为（只保留 apply / 升级轮询），供全局
 *   ApplyPendingWatcher 在非服务器页使用，避免每个管理页都多打服务器请求。
 */
export const SERVER_ATTENTION_POLL_MS = 5_000;
export const SERVER_IDLE_POLL_MS = 15_000;
/** 有升级在途时的服务器列表 / 升级历史轮询间隔。 */
export const AGENT_UPGRADE_POLL_MS = 15_000;
/** 概览 KPI 在全部在线时的常规轮询间隔。 */
export const OVERVIEW_STATS_POLL_MS = 15_000;

export interface ServerRefreshSource {
  status?: string | null;
  last_seen_at?: number | null;
  agent_version?: string | null;
  agent_target_version?: string | null;
}

/** 离线 / 从未上线（新建后等待接入）需要更密的短轮询。 */
export function serverNeedsAttention(server: ServerRefreshSource): boolean {
  return server.status !== "online" || server.last_seen_at == null;
}

/**
 * 服务器列表的 `refetchInterval` 计算。
 *
 * `applyPollMs` 是 apply 等待期间调用方显式传的快轮询（1.5 秒），优先级最高；
 * 否则按是否有离线 / 升级中决定 5s / 15s。`poll: false` 表示不启用默认状态
 * 轮询（ApplyPendingWatcher 用），但仍保留原来的 apply / 升级轮询语义。
 */
export function serverRefetchInterval(
  servers: readonly ServerRefreshSource[] | null | undefined,
  options: { applyPollMs?: number; poll?: boolean } = {},
): number | false {
  const applyPollMs = options.applyPollMs;
  if (applyPollMs && applyPollMs > 0) return applyPollMs;

  const list = servers ?? [];
  const pendingUpgrade = list.some((server) =>
    hasPendingAgentUpgrade({
      agent_version: server.agent_version ?? null,
      agent_target_version: server.agent_target_version,
    }),
  );
  const attention = list.some(serverNeedsAttention);
  if (pendingUpgrade) {
    // 有服务器离线时等它上线比等升级收敛更紧急，用短间隔；否则沿用 15 秒。
    return attention && options.poll !== false
      ? SERVER_ATTENTION_POLL_MS
      : AGENT_UPGRADE_POLL_MS;
  }
  if (options.poll === false) return false;
  return attention ? SERVER_ATTENTION_POLL_MS : SERVER_IDLE_POLL_MS;
}

export interface OverviewStatsRefreshSource {
  alerts?: { offline_servers?: number | null } | null;
}

/**
 * 概览 KPI 的 `refetchInterval`：有离线服务器时 5 秒，否则 15 秒。
 *
 * 与 `useServers` 同一套节奏：概览的在线数 / 离线告警来自 `/stats/overview`，
 * 只看服务器列表不足以让 KPI 更新。`poll: false` 可关闭。
 */
export function overviewStatsRefetchInterval(
  stats: OverviewStatsRefreshSource | null | undefined,
  options: { poll?: boolean } = {},
): number | false {
  if (options.poll === false) return false;
  const offline = stats?.alerts?.offline_servers ?? 0;
  return offline > 0 ? SERVER_ATTENTION_POLL_MS : OVERVIEW_STATS_POLL_MS;
}
