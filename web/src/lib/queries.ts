import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  trackApplyRequest,
  useApplyPendingWatcher,
} from "@/lib/useApplyPendingWatcher";
import {
  api,
  ApiError,
  type AgentUpgrade,
  type AgentUpgradeBatch,
  type AgentUpgradeBatchDetail,
  type AgentUpgradeInput,
  type AlertTestResponse,
  type ApplyResult,
  type ApiTokenRow,
  type AuditListQuery,
  type BackupInfo,
  type BatchDisableOverQuotaResponse,
  type BatchRenewExpiredResponse,
  type BindUserPackageInput,
  type CancelOrderInput,
  type Certificate,
  type ChangePasswordInput,
  type Chain,
  type ChainLatencyPoint,
  type ChainProbeResponse,
  type ChainTemplate,
  type CleanupEnforcementEventsResponse,
  type CreateAgentUpgradeBatchInput,
  type CreateApiTokenInput,
  type CreateApiTokenResponse,
  type CreateCertificateInput,
  type CreateChainPayload,
  type CreateChainTemplateInput,
  type CreateForwardInput,
  type CreateMeChainInput,
  type CreateMeForwardInput,
  type CreateNodeInput,
  type NodeWriteResponse,
  type NodeDeleteResponse,
  type CreateOutboundInput,
  type CreatePackageInput,
  type CreateRedeemCodesInput,
  type CreateStoreOrderInput,
  type CreateRoutingRuleInput,
  type CreateRuleTemplateInput,
  type CreateSubscriptionTemplateInput,
  type CreateServerInput,
  type CreateServerResponse,
  type CreateUserInput,
  type EnforcementEvent,
  type EnforcementEventsResponse,
  type EnforcementEventStatus,
  type Forward,
  type ForwardUsage,
  type Health,
  type MeChain,
  type MeChainsResponse,
  type MeChainTemplatesResponse,
  type MeForward,
  type MeForwardsResponse,
  type MeForwardUsage,
  type LoginHistoryResponse,
  type LoginSession,
  type MeNodeStatusResponse,
  type MeNodeUsage,
  type MeStoreResponse,
  type MeSummary,
  type MeTelegram,
  type MeTraffic,
  type Node,
  type NodeListQuery,
  type NodeSummary,
  type NodeTraffic,
  type NodeTrafficDetail,
  type Outbound,
  type OverQuotaUserCountResponse,
  type OverviewChainHealthResponse,
  type OverviewData,
  type OverviewServerHealthResponse,
  type OverviewStats,
  type Order,
  type OrderStatusKind,
  type Package,
  type Paged,
  type PublicStatus,
  type PublicSite,
  type PublicStatusDetail,
  type PublicStatusServerChoice,
  type RevokeSessionResponse,
  type RoutingRule,
  type RuleTemplate,
  type SubscriptionTemplate,
  type SubscriptionTemplatePreview,
  type SubscriptionFetchesResponse,
  type SubscriptionAlert,
  type ResetServerTokenResponse,
  type ResetSubscriptionResponse,
  type ResetSubscriptionSecretResponse,
  type RedeemCode,
  type RedeemResult,
  type RemoteBackupRunResult,
  type RemoteBackupStatus,
  type RemoteBackupTestResult,
  type RestoreBackupResponse,
  type Server,
  type ServerMetrics,
  type SessionUser,
  type Settings,
  type Subscription,
  type TcpingResult,
  type StoreOrder,
  type TelegramBindCode,
  type TelegramPrefKind,
  type TelegramPrefsResponse,
  type TrafficStats,
  type UpdateChainInput,
  type UpdateChainTemplateInput,
  type UpdateForwardInput,
  type UpdateMeChainInput,
  type UpdateNodeInput,
  type UpdateOutboundInput,
  type UpdatePackageInput,
  type UpdatePackageStoreInput,
  type UpdatePublicStatusServersResponse,
  type UpdateRoutingRuleInput,
  type UpdateRuleTemplateInput,
  type UpdateSubscriptionTemplateInput,
  type UpdateServerInput,
  type UpdateSettingsInput,
  type UpdateUserInput,
  type UpdateUserPackageInput,
  type UserPackageView,
  type UserView,
} from "@/lib/api";
import type { UpdatesResponse } from "@/lib/updates";
import {
  LOGIN_HISTORY_LIMIT,
  SUBSCRIPTION_FETCHES_LIMIT,
} from "@/lib/meActivity";
import {
  ME_NODES_PAGE_SIZE,
  isFirstMeNodesPage,
  paginateMeSummary,
} from "@/lib/meNodes";
import { compareRoutingRules } from "@/lib/outbounds";
import {
  USERS_LEGACY_FETCH_LIMIT,
  USERS_PAGE_SIZE,
  type UsersListResponse,
  hasServerUserTotal,
  replaceUserInList,
  usersPageQuery,
} from "@/lib/usersList";
import { shouldPollAgentBatch } from "@/lib/agentUpgradeBatch";
import {
  AGENT_UPGRADE_POLL_MS,
  overviewStatsRefetchInterval,
  serverRefetchInterval,
} from "@/lib/serverRefresh";
import {
  ME_STORE_POLL_MS,
  hasOpenStoreOrders,
  hasPendingStoreOrders,
  memberStoreOrdersRefetchInterval,
} from "@/lib/storeRefresh";
import {
  nextPublicStatusFailureStreak,
  PUBLIC_STATUS_POLL_MS,
  publicStatusRetryDelay,
  type PublicStatusFailureStreak,
} from "@/lib/publicStatus";
import {
  activePublicStatusTerminal,
  nextPublicStatusTerminal,
  publicStatusTerminalKind,
  TERMINAL_DETAIL_RECHECK_MS,
  type PublicStatusTerminalKind,
  type PublicStatusTerminalState,
} from "@/lib/statusDetailRequest";
import {
  publicWhitelistErrorKind,
  withBillingVisibility,
} from "@/lib/publicStatusSettings";
import { invalidateQueryKeys } from "@/lib/queryInvalidation";
import { publishAuthSync } from "@/lib/authSync";
import {
  CHAIN_HEALTH_POLL_MS,
  isChainHealthUnsupported,
} from "@/lib/chainHealth";
import { nextTelegramPrefs } from "@/lib/telegramBot";
import {
  isChainTemplateInsightUnsupported,
  normalizeChainTemplateDetail,
  normalizeChainTemplateList,
  type ChainTemplateDetail,
  type ChainTemplateListSnapshot,
} from "@/lib/chainTemplateInsight";
import { isServerHealthUnsupported } from "@/lib/serverHealth";
import type { MetricRange } from "@/lib/serverTrend";
import {
  runOneClickProtect,
  type OneClickProtectResult,
} from "@/lib/oneClickProtect";

/** P5：批量升级进度面板的轮询间隔。 */
const AGENT_BATCH_POLL_MS = 5_000;

export const queryKeys = {
  me: ["me"] as const,
  /**
   * 未分页的完整 summary（旧契约）。
   *
   * 分页 key 都挂在它下面（`["me","summary",...]`），所以购买 / 重置后
   * 现有的 `invalidateQueries({ queryKey: meSummary })` 会连带刷新分页缓存，
   * 不需要每个调用点各写一次。
   */
  meSummary: ["me", "summary"] as const,
  /** `/me/summary` 的指定页（订阅页首页）。limit / offset 进 key，避免串页。 */
  meSummaryPage: (limit: number, offset = 0) =>
    ["me", "summary", "page", limit, offset] as const,
  /** 订阅页的无限列表：按 limit 分缓存，页内 offset 由 useInfiniteQuery 管。 */
  meSummaryNodes: (limit: number) =>
    ["me", "summary", "nodes", limit] as const,
  meTraffic: (days: number) => ["me", "traffic", days] as const,
  /** 按节点用量（近 N 天）；窗口天数进 key。 */
  meNodeUsage: (days: number) => ["me", "node-usage", days] as const,
  /** 按节点的服务器状态；与节点列表同源，单独缓存。 */
  meNodeStatus: ["me", "node-status"] as const,
  /** 用户自己的转发日表（近 N 天，只读）。 */
  meForwardUsage: (days: number) => ["me", "forward-traffic", days] as const,
  meEvents: (limit: number) => ["me", "events", limit] as const,
  /** 订阅拉取记录（订阅动态卡）。 */
  meSubscriptionFetches: (limit: number) =>
    ["me", "subscription-fetches", limit] as const,
  /** 登录明细（概览的登录记录卡）。 */
  meLoginHistory: (limit: number) => ["me", "login-history", limit] as const,
  /** 订阅泄露预警；与拉取记录分开缓存，重置链接后单独失效。 */
  meSubscriptionAlert: ["me", "security", "subscription-alert"] as const,
  /** 用户通知 Bot：绑定状态 + 四类偏好。 */
  meTelegram: ["me", "telegram"] as const,
  /** 登录设备：用户自己的会话列表。 */
  sessions: ["sessions"] as const,
  /** 管理员查看某用户的会话。 */
  userSessions: (userId: string) => ["user", userId, "sessions"] as const,
  /** 用户自助转发：列表响应里同时带配额与可用服务器。 */
  myForwards: ["me", "forwards"] as const,
  /** 用户自助建链：列表 + 配额。 */
  myChains: ["me", "chains"] as const,
  /** 用户可见链模板：启用中 + 套餐白名单。 */
  myChainTemplates: ["me", "chain-templates"] as const,
  /** 管理员链模板列表。 */
  chainTemplates: ["chain-templates"] as const,
  health: ["health"] as const,
  /** P10：公开状态页；不需要登录态，单独缓存。 */
  publicStatus: ["public-status"] as const,
  /** 用户商店：套餐与待处理订单；下单 / 兑换后失效。 */
  meStore: ["me", "store"] as const,
  /** 用户自己的商店订单（与商店快照分开缓存）。 */
  meStoreOrders: ["me", "store", "orders"] as const,
  /** 用户端「联系管理员」与公告横幅共用的公开信息；不需要登录。 */
  publicSite: ["public-site"] as const,
  /** 单机详情；按 id 缓存，列表轮询与详情轮询互不覆盖。 */
  publicStatusDetail: (id: string) => ["public-status", "detail", id] as const,
  /** 管理端「公开节点」白名单；与公开页数据分开缓存。 */
  publicStatusServers: ["public-status", "servers"] as const,
  statsOverview: ["stats", "overview"] as const,
  /** 概览「超额用户」预检人数；对话框打开时才请求，和统计分开缓存。 */
  overQuotaUsers: ["users", "over-quota", "count"] as const,
  /**
   * 概览聚合（P14）：窗口天数 + 服务器筛选进 key。
   * 选中集按字典序归一化，避免「先选 A 再选 B」与「先选 B 再选 A」重复请求。
   */
  overview: (days: number, serverIds: readonly string[] = []) =>
    ["overview", days, [...serverIds].sort().join(",")] as const,
  /**
   * 服务器状态视图：窗口小时数、桶宽、筛选集合与 `summary_only` 进 key。
   *
   * `summary_only` 必须进 key：同一个筛选集合的「全量桶」与「只要汇总」是
   * 两份响应，共用一个 key 会互相覆盖（KPI 拿到 buckets，或热力图拿到空 servers）。
   */
  serverHealth: (
    hours: number,
    bucket: number,
    serverIds: readonly string[] = [],
    summaryOnly = false,
  ) =>
    [
      "overview",
      "server-health",
      hours,
      bucket,
      summaryOnly ? "summary" : "full",
      [...serverIds].sort().join(","),
    ] as const,
  /** 链路时延视图：窗口小时数、桶宽与筛选集合进 key。 */
  chainHealth: (
    hours: number,
    bucket: number,
    serverIds: readonly string[] = [],
  ) =>
    [
      "overview",
      "chain-health",
      hours,
      bucket,
      [...serverIds].sort().join(","),
    ] as const,
  /** 转发链模板洞察：列表与详情分开缓存，详情不牵动列表。 */
  chainTemplateInsights: ["overview", "chain-templates"] as const,
  chainTemplateInsight: (id: string, hours: number) =>
    ["overview", "chain-templates", id, hours] as const,
  statsTraffic: (days: number) => ["stats", "traffic", days] as const,
  /** 管理员转发日表对账；窗口天数进 key，切换窗口即换查询。 */
  forwardUsage: (days: number) => ["forward-traffic", days] as const,
  statsNodes: (serverId: string, days: number) =>
    ["stats", "nodes", { serverId, days }] as const,
  statsNode: (nodeId: string, days: number, top: number) =>
    ["stats", "node", nodeId, { days, top }] as const,
  servers: ["servers"] as const,
  /**
   * 管理端历史指标：server + range 进 key，**tab 不进**。
   * 一次请求带全部序列，切换 tab 只是换渲染，不会重新请求。
   */
  serverMetrics: (serverId: string, range: MetricRange) =>
    ["server-metrics", serverId, range] as const,
  agentUpgrades: (serverId: string) =>
    ["agent-upgrades", serverId] as const,
  /** P5：批次列表与单批次详情分开缓存，详情轮询不牵动列表。 */
  agentUpgradeBatches: (limit: number) =>
    ["agent-upgrade-batches", limit] as const,
  agentUpgradeBatch: (batchId: string) =>
    ["agent-upgrade-batch", batchId] as const,
  enforcementEvents: (limit: number, status: EnforcementEventStatus) =>
    ["enforcement", "events", status, limit] as const,
  /**
   * 审计日志：筛选条件与每页条数都进 key，切换筛选即换一条查询（列表自动重置）。
   * 分页游标不进 key，由 infinite query 的 `pageParam` 管理。
   */
  auditLog: (query: AuditListQuery) =>
    [
      "audit",
      query.limit,
      query.action ?? "",
      query.actor ?? "",
      query.target ?? "",
    ] as const,
  ruleTemplates: ["rule-templates"] as const,
  subscriptionTemplates: ["subscription-templates"] as const,
  nodes: (serverId: string) => ["nodes", serverId] as const,
  /** 全局节点列表：不属于任何单台服务器，单独一个 key。 */
  allNodes: ["nodes", "all"] as const,
  outbounds: (serverId: string) => ["outbounds", serverId] as const,
  forwards: (serverId: string) => ["forwards", serverId] as const,
  /** 转发链是全局资源，与服务器无关，单独一个 key。 */
  chains: ["chains"] as const,
  /** 延迟历史：时间窗进 key，切换窗口即换查询并重新请求。 */
  chainLatency: (chainId: string, hours: number) =>
    ["chains", chainId, "latency", hours] as const,
  chainProbe: (chainId: string, hours: number) =>
    ["chains", chainId, "availability", hours] as const,
  routingRules: (serverId: string) =>
    ["routing-rules", serverId] as const,
  certificates: ["certificates"] as const,
  users: (q: string) => ["users", { q }] as const,
  /** 分页页：页码 / 搜索词进 key，翻页与换搜索各自独立缓存。 */
  usersPage: (q: string, page: number) =>
    ["users", "page", { q, page }] as const,
  /** P6：订阅列表带生效规则模板；与用户列表分开缓存，避免互相污染。 */
  subscriptions: (q: string) => ["subscriptions", { q }] as const,
  packages: ["packages"] as const,
  /** 管理端订单列表：状态筛选进 key，切换筛选即换查询。 */
  orders: (status: OrderStatusKind | "") => ["orders", status] as const,
  /** 某套餐的兑换码（`unused` 区分全部 / 未使用）。 */
  redeemCodes: (packageId: string, unused: boolean) =>
    ["redeem-codes", packageId, unused] as const,
  userPackages: (userId: string) => ["user", userId, "packages"] as const,
  settings: ["settings"] as const,
  /** 作用域化 API Token 列表（只含元数据，不含明文）。 */
  apiTokens: ["api-tokens"] as const,
  /** P17：版本更新状态（master 最新版本 + Agent 版本分布）。 */
  updates: ["updates"] as const,
  /** 已认证的面板版本（侧边栏展示；匿名 health 不再暴露）。 */
  serverVersion: ["server-version"] as const,
  /** P7：备份信息（当前库大小 + 待恢复状态），与设置分开缓存。 */
  backupInfo: ["backup", "info"] as const,
  /** 异地备份（WebDAV）状态；上传/保存后手动失效。 */
  remoteBackup: ["backup", "remote"] as const,
};

/** 401 统一由 QueryCache / MutationCache 的全局 onError 处理。 */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

/**
 * 概览 KPI / 告警计数依赖流量、用户、套餐、服务器等几乎所有写操作。
 * 成功变更后统一失效，避免概览继续展示旧数字。
 */
export function invalidateStatsOverview(
  queryClient: ReturnType<typeof useQueryClient>,
): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.statsOverview });
}

export function useMe() {
  return useQuery<SessionUser>({
    queryKey: queryKeys.me,
    queryFn: async () => (await api.me()).user,
    retry: false,
    staleTime: 60_000,
  });
}

/**
 * 面板名称：登录页与侧边栏都要显示，但未登录时拿不到 /settings，
 * 所以走公开的 /health。拿不到时回落到 "pierwave"，不要让标题空着。
 */
export function usePanelName(): string {
  const health = useHealth();
  const name = health.data?.panel_name?.trim();
  return name && name.length > 0 ? name : "pierwave";
}

export function useHealth(options: { enabled?: boolean } = {}) {
  return useQuery<Health>({
    queryKey: queryKeys.health,
    queryFn: api.health,
    enabled: options.enabled ?? true,
    retry: false,
    staleTime: 5 * 60_000,
  });
}

/** 登录后的面板版本；与公开 health（只有状态 / 名称）分开请求。 */
export function useServerVersion() {
  return useQuery<{ version: string }>({
    queryKey: queryKeys.serverVersion,
    queryFn: api.version,
    retry: false,
    staleTime: 5 * 60_000,
  });
}

/**
 * P10：公开状态页数据。
 *
 * 正常态每 20 秒自动刷新（`PUBLIC_STATUS_POLL_MS`），与页面「更新于 HH:MM:SS」
 * 同步；页签隐藏时暂停，恢复可见时 `useRefetchWhenVisible` 立刻补拉一次。
 *
 * 失败态不再继续固定 20 秒轮询：按 5s / 10s / 20s / 40s / 60s 退避，
 * 减少主控故障期间的无谓请求。404 表示公开页被关闭，重试没有意义，
 * 直接停止轮询；访客刷新页面才会重新检查。
 *
 * `retry: false` 让「开关关闭」的 404 立刻落到「状态页未开放」，
 * 而不是先转一圈重试。
 */
export function usePublicStatus(options: { enabled?: boolean } = {}) {
  const enabled = options.enabled ?? true;
  // 跨轮询的连续失败次数：React Query 的 fetchFailureCount 每次请求都会归零，
  // 自己用成功 / 失败计数维护，成功后清零。
  const failureStreak = useRef<PublicStatusFailureStreak>({
    dataUpdateCount: 0,
    errorUpdateCount: 0,
    failures: 0,
  });

  const query = useQuery<PublicStatus>({
    queryKey: queryKeys.publicStatus,
    // 后端把 billing_hidden 放在顶层，契约也允许每台一份：查询层合并成
    // 页面只读的 per-server 形状，两种后端都能正确显示「未公开」。
    queryFn: async () => withBillingVisibility(await api.publicStatus()),
    // 公开详情页默认只走单机详情接口；列表快照只在旧后端没有详情接口时
    // 才作为兜底打开，避免正常详情页为了页头字段拉整份列表。
    enabled,
    retry: false,
    // 比轮询间隔短：切回页签时 15 秒前的数据已经算旧，不会拿着它当权威值。
    staleTime: 15_000,
    refetchInterval: (query) => {
      // 关闭是管理员的选择，不是故障：停止轮询，别在后台继续打 404。
      if (
        query.state.error instanceof ApiError &&
        query.state.error.status === 404
      ) {
        return false;
      }

      failureStreak.current = nextPublicStatusFailureStreak(
        failureStreak.current,
        query.state,
      );
      if (query.state.status === "error") {
        return publicStatusRetryDelay(failureStreak.current.failures);
      }
      return PUBLIC_STATUS_POLL_MS;
    },
    // 页签隐藏时 React Query 本身就跳过这个 interval；显式写出来，
    // 避免以后有人把全局默认改成 true 时悄悄恢复后台轮询。
    refetchIntervalInBackground: false,
  });
  useRefetchWhenVisible(query.refetch, enabled);
  return query;
}

/**
 * 用户端「联系管理员」与公告横幅共用的公开信息。
 *
 * 未登录也要能取；旧后端 404 是「尚未上线」而不是故障，`retry: false`
 * 让组件立刻退化成纯文本。多个 `ContactAdminLink` 共享同一份缓存，
 * 整页只会发一次请求。
 */
export function usePublicSite() {
  return useQuery<PublicSite>({
    queryKey: queryKeys.publicSite,
    queryFn: api.publicSite,
    retry: false,
    staleTime: 60_000,
  });
}

/**
 * 公开状态页单机详情（`GET /api/v1/public/status/:id`）。
 *
 * 与列表查询同节奏：正常态 20 秒轮询、切回页签立即补拉；`retry: false` 让
 * 旧后端的 404 立刻返回，调用方用列表数据兜底，而不是把详情页打成错误态。
 * 新后端明确的业务 404（隐藏 / 关闭）是终态：停止轮询并清掉旧详情缓存。
 *
 * 终态保存在独立 state 里，不依赖 `query.error` 单独存活：判定终态后
 * `removeQueries` 会把错误一起清掉，query 回到 pending；页面必须继续按
 * 终态渲染「未找到 / 未公开」面板，而不是 loading 骨架。
 *
 * 终态期间每 `TERMINAL_DETAIL_RECHECK_MS`（≤25s）自动复查一次，切回页签
 * 也会立即复查；复查成功清终态并按 20 秒恢复轮询，失败则保持终态。
 */
export interface PublicStatusDetailResult {
  query: ReturnType<typeof useQuery<PublicStatusDetail>>;
  /** 已确认的业务终态（隐藏 / 关闭）；缓存清掉后仍保留，换 id 自动失效。 */
  terminal: PublicStatusTerminalKind | null;
}

export function usePublicStatusDetail(
  id: string,
): PublicStatusDetailResult {
  const queryClient = useQueryClient();
  // 明确的 404（关闭 / 隐藏）是终态：停止查询并真正删除旧详情缓存。
  // setQueryData(key, undefined) 在 TanStack Query v5 里是 no-op（返回 undefined
  // 表示跳过写入），缓存仍在；这里改用 removeQueries 才真的清掉旧数据。
  const [stopped, setStopped] = useState(false);
  // 终态独立于 query.error 保存：removeQueries 清掉错误对象后仍能渲染终态。
  // 记录所属 id，换 id 时旧终态自动失效（不把上一台的「未找到」套到新页面）。
  const [terminalState, setTerminalState] =
    useState<PublicStatusTerminalState | null>(null);
  useEffect(() => {
    setStopped(false);
    setTerminalState(null);
  }, [id]);
  const terminal = activePublicStatusTerminal(terminalState, id);
  const query = useQuery<PublicStatusDetail>({
    queryKey: queryKeys.publicStatusDetail(id),
    queryFn: async () => api.publicStatusDetail(id),
    enabled: Boolean(id) && !stopped,
    retry: false,
    staleTime: 15_000,
    refetchInterval: (query) => {
      // 任何 404 都停止轮询（旧后端没有详情接口 / 公开页关闭 / 服务器隐藏）。
      if (
        query.state.error instanceof ApiError &&
        query.state.error.status === 404
      ) {
        // 已有业务终态时，复查若拿到无 code 的 404（旧后端 / 网关）仍按上限
        // 自动复查；没有终态（旧后端本就没有详情接口）才停止并走列表兜底。
        if (terminal) return TERMINAL_DETAIL_RECHECK_MS;
        return false;
      }
      return PUBLIC_STATUS_POLL_MS;
    },
    refetchIntervalInBackground: false,
  });
  const errorCode = query.error instanceof ApiError ? query.error.code : null;
  const terminalKind = publicStatusTerminalKind(errorCode);
  // 404 也可能是旧后端「没有详情接口」：那种情况由列表兜底，只有新后端
  // 明确的 public_status.disabled / not_found 才是停止查询的终态。
  useEffect(() => {
    if (terminalKind) {
      setTerminalState((current) =>
        nextPublicStatusTerminal(current, {
          type: "terminal",
          id,
          code: errorCode,
        }),
      );
      setStopped(true);
      // 真正删缓存（旧详情 / 旧错误一起清掉），避免隐藏→公开后继续展示旧数据。
      queryClient.removeQueries({
        queryKey: queryKeys.publicStatusDetail(id),
        exact: true,
      });
      return;
    }
    if (query.isSuccess) {
      // 复查 / 轮询成功：清掉本 id 的终态，恢复正常的 20 秒轮询。
      setTerminalState((current) =>
        nextPublicStatusTerminal(current, { type: "success", id }),
      );
      setStopped(false);
    }
  }, [errorCode, terminalKind, id, query.isSuccess, queryClient]);
  // 终态不是永久状态：terminal 期间定时重新放行查询，公开恢复后自动补拉。
  // 间隔必须 ≤25s（再公开后恢复轮询的上限）；复查期间页面仍按 terminal
  // 渲染终态面板，不会闪回 loading。
  useEffect(() => {
    if (!stopped) return;
    const timer = window.setTimeout(
      () => setStopped(false),
      TERMINAL_DETAIL_RECHECK_MS,
    );
    return () => window.clearTimeout(timer);
  }, [stopped, id]);
  // terminal 期间也监听可见性：切回页签立即复查（比定时器更快恢复），
  // 复查成功会清终态并恢复轮询；未成功则继续显示终态。正常态同样适用。
  useRefetchWhenVisible(query.refetch, Boolean(id));
  return {
    query,
    terminal,
  };
}

/**
 * 页签重新可见时立刻补拉一次。
 *
 * 全局 `refetchOnWindowFocus: false`，且 staleTime 可能还没过，所以不能依赖
 * React Query 的 focus 行为；探针页在后台待了一段时间后切回来，第一帧就该是
 * 新数据，而不是再等下一个 20 秒。`refetch` 由 observer 提供，引用稳定，
 * 监听只注册一次。
 */
function useRefetchWhenVisible(refetch: () => unknown, enabled = true) {
  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void refetch();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [enabled, refetch]);
}

/**
 * 管理端「公开节点」白名单。
 *
 * 后端可能尚未上线：`retry: false` 让 404 立刻落到设置页的「当前后端不支持
 * 该功能」，不阻塞同卡其它开关。列表包含未公开节点，所以设置页才能勾选。
 */
export function usePublicStatusServers() {
  return useQuery<PublicStatusServerChoice[]>({
    queryKey: queryKeys.publicStatusServers,
    queryFn: async () => (await api.publicStatusServers.list()).items,
    // 只有 404 / `settings.unknown_key` 才是旧后端不支持；500 / 403 等真实
    // 失败交给卡片显示行内错误 + 重试按钮，不能被误报成「功能未上线」。
    retry: (failureCount, error) =>
      publicWhitelistErrorKind(error) === "error" && failureCount < 1,
    staleTime: 30_000,
  });
}

/**
 * 保存公开页白名单：`PUT /api/v1/public-status/servers`。
 *
 * 成功后排空两份缓存：白名单本身要重新拉（`public_visible` 变了），
 * 公开页数据也可能因为节点被隐藏而变化。
 */
export function useUpdatePublicStatusServers() {
  const queryClient = useQueryClient();
  return useMutation<UpdatePublicStatusServersResponse, Error, string[]>({
    mutationFn: (ids) => api.publicStatusServers.update(ids),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.publicStatusServers,
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.publicStatus });
    },
  });
}

/**
 * 既有概览统计：第一行 KPI 与告警计数。后端接口可能尚未上线，页面自行处理 404 文案。
 *
 * 管理员停留在概览等待 Agent 上线 / 掉线时，KPI 必须自己更新：有离线服务器
 * 时 5 秒、全部在线时 15 秒轮询；`poll: false` 可关闭，`enabled` 控制是否请求。
 * 与 `useServers` 共用同一套节奏（见 `lib/serverRefresh.ts`）。
 */
export function useOverviewStats(
  options: { enabled?: boolean; poll?: boolean } = {},
) {
  return useQuery<OverviewStats>({
    queryKey: queryKeys.statsOverview,
    queryFn: api.stats.overview,
    enabled: options.enabled ?? true,
    staleTime: 30_000,
    refetchInterval: (query) =>
      overviewStatsRefetchInterval(query.state.data, { poll: options.poll }),
    // 页签隐藏时停止轮询；回到前台由下一次 interval / 手动刷新补拉。
    refetchIntervalInBackground: false,
  });
}

/**
 * 概览聚合（P14）：图表、协议分布、转发链告警与 Top 5。
 *
 * 与 `useOverviewStats` 分开缓存：新接口尚未上线时只让新增卡片降级，
 * 既有 KPI / 告警卡仍可用。`days` 必须为正数。
 */
export function useOverview(
  days: number,
  serverIds: readonly string[] = [],
  enabled = true,
) {
  return useQuery<OverviewData>({
    queryKey: queryKeys.overview(days, serverIds),
    queryFn: () => api.overview.get(days, serverIds),
    enabled: enabled && days > 0,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

/**
 * 服务器状态视图：7 天 × 1 小时桶。
 *
 * `serverIds` 非空时交给后端筛选；全选（或未筛选）时传空数组。
 *
 * 旧主控没有该接口时返回 404；这里把 404 转成 `null`（查询成功），
 * 页面据此显示「该功能需要新版本主控」，而不是报错 + 无意义的重试。
 * 其它错误（500 / 网络）仍按错误态处理。
 */
export function useServerHealth(
  hours = 168,
  bucket = 3600,
  serverIds: readonly string[] = [],
  enabled = true,
) {
  return useQuery<OverviewServerHealthResponse | null>({
    queryKey: queryKeys.serverHealth(hours, bucket, serverIds),
    queryFn: async () => {
      try {
        return await api.overview.serverHealth(hours, bucket, serverIds);
      } catch (error) {
        if (isServerHealthUnsupported(error)) return null;
        throw error;
      }
    },
    enabled: enabled && hours > 0,
    retry: false,
    staleTime: 60_000,
    // 切换筛选 / 时窗时保留上一份快照，避免整块视图退回骨架态。
    placeholderData: keepPreviousData,
  });
}

/**
 * 服务器状态视图的 **24h 汇总**：`summary_only=1`，不带 buckets。
 *
 * `serverIds` 是**全部**筛选 id（不能用当前页）：KPI 要的是全量口径。
 * 响应里 `servers` 恒为 `[]`；旧主控忽略该参数、返回非空 `servers`，
 * 调用方据此降级为旧的「一次取全量、前端切片」路径。
 */
export function useServerHealthSummary(
  hours = 168,
  bucket = 3600,
  serverIds: readonly string[] = [],
  enabled = true,
) {
  return useQuery<OverviewServerHealthResponse | null>({
    queryKey: queryKeys.serverHealth(hours, bucket, serverIds, true),
    queryFn: async () => {
      try {
        return await api.overview.serverHealth(hours, bucket, serverIds, true);
      } catch (error) {
        if (isServerHealthUnsupported(error)) return null;
        throw error;
      }
    },
    enabled: enabled && hours > 0,
    retry: false,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
}

/**
 * 链路时延视图：24h/7d 的链路 P10–P90 / P50 曲线、逐段时延与诊断。
 *
 * `serverIds` 非空时交给后端筛选；全选（或未筛选）时传空数组。
 *
 * 旧主控没有该接口时返回 404；这里把 404 / 403 转成 `null`（查询成功），
 * 页面据此显示「该功能需要新版本主控」，而不是报错 + 无意义的重试。
 * 其它错误（500 / 网络）仍按错误态处理。
 */
export function useChainHealth(
  hours = 24,
  bucket = 900,
  serverIds: readonly string[] = [],
  enabled = true,
) {
  return useQuery<OverviewChainHealthResponse | null>({
    queryKey: queryKeys.chainHealth(hours, bucket, serverIds),
    queryFn: async () => {
      try {
        return await api.overview.chainHealth(hours, bucket, serverIds);
      } catch (error) {
        if (isChainHealthUnsupported(error)) return null;
        throw error;
      }
    },
    enabled: enabled && hours > 0,
    retry: false,
    staleTime: CHAIN_HEALTH_POLL_MS,
    // 24h ↔ 7d 切换时继续用上一份快照渲染：详情弹窗不能因 isPending 被卸载。
    placeholderData: keepPreviousData,
    // 旧主控返回 null 后停止轮询：升级前的每次 404 都没有信息量。
    refetchInterval: (query) =>
      query.state.data === null ? false : CHAIN_HEALTH_POLL_MS,
    refetchIntervalInBackground: false,
  });
}

/**
 * 转发链模板洞察（列表）：链路时延 tab 底部的「转发链模板」区块。
 *
 * 旧主控没有该接口时返回 404；与 chain-health 一样转成 `null`（查询成功），
 * 区块显示「需要新版本主控」，不做无意义的重试。403 是权限问题，照常报错。
 */
export function useChainTemplateInsights(enabled = true) {
  return useQuery<ChainTemplateListSnapshot | null>({
    queryKey: queryKeys.chainTemplateInsights,
    queryFn: async () => {
      try {
        return normalizeChainTemplateList(
          await api.overview.chainTemplateInsights(),
        );
      } catch (error) {
        if (isChainTemplateInsightUnsupported(error)) return null;
        throw error;
      }
    },
    enabled,
    retry: false,
    staleTime: 60_000,
    // 旧主控返回 null 后停止轮询；正常时 1 分钟刷新一次。
    refetchInterval: (query) =>
      query.state.data === null ? false : 60_000,
    refetchIntervalInBackground: false,
  });
}

/** 单个模板的详情；只有 404 降级成「需要新版本主控」，403 照常报错。 */
export function useChainTemplateInsight(
  id: string | null,
  hours = 24,
) {
  const templateId = id ?? "";
  return useQuery<ChainTemplateDetail | null>({
    queryKey: queryKeys.chainTemplateInsight(templateId, hours),
    queryFn: async () => {
      try {
        return normalizeChainTemplateDetail(
          await api.overview.chainTemplateInsight(templateId, hours),
        );
      } catch (error) {
        if (isChainTemplateInsightUnsupported(error)) return null;
        throw error;
      }
    },
    enabled: templateId !== "",
    retry: false,
    staleTime: 60_000,
    // 24h ↔ 7d 切换时先保留上一份详情，弹窗不能被拆掉重挂骨架。
    placeholderData: keepPreviousData,
  });
}

/** 近 N 天流量趋势；后端会把缺数据的日期补 0。 */
export function useTraffic(days: number) {
  return useQuery<TrafficStats>({
    queryKey: queryKeys.statsTraffic(days),
    queryFn: () => api.stats.traffic(days),
    enabled: days > 0,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
}

/**
 * 管理员转发日表对账：窗口合计 + 每日明细 + 按转发聚合。
 * 只读；已删除的转发/用户由后端保留行，前端按当前语言显示占位名。
 */
export function useForwardUsage(days: number) {
  return useQuery<ForwardUsage>({
    queryKey: queryKeys.forwardUsage(days),
    queryFn: () => api.forwardTraffic({ days }),
    enabled: days > 0,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

/**
 * 单台服务器的节点流量列表（P2）。
 *
 * 后端可能暂时 404：这里不重试，由节点列表把失败降级成「—」，
 * 详情 Sheet 再给出可重试的中文错误态。
 */
export function useNodeTraffic(serverId: string, days: number) {
  return useQuery<NodeTraffic[]>({
    queryKey: queryKeys.statsNodes(serverId, days),
    queryFn: async () => (await api.stats.nodes({ days, serverId })).items,
    enabled: Boolean(serverId) && days > 0,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  });
}

/** 单个节点的流量趋势与 Top 用户（P2）。 */
export function useNodeTrafficDetail(nodeId: string, days: number, top: number) {
  return useQuery<NodeTrafficDetail>({
    queryKey: queryKeys.statsNode(nodeId, days, top),
    queryFn: () => api.stats.nodeDetail(nodeId, { days, top }),
    enabled: Boolean(nodeId) && days > 0,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    retry: false,
  });
}

/**
 * 用户自助摘要。后端接口可能尚未上线，页面自行处理 404 文案。
 *
 * 不传 `options` = 旧行为：完整节点数组，缓存 key 仍是 `["me","summary"]`，
 * 其它 `/me` 页面（选节点下拉、概览计数）不需要改。
 *
 * 传 `nodesLimit` 时只取一页，key 带 limit / offset；从概览切到订阅页时，
 * 用已缓存的完整 summary 本地切一份首页占位，避免闪骨架或先渲染全量磁贴。
 */
export function useMeSummary(options?: {
  nodesLimit?: number;
  nodesOffset?: number;
  /**
   * 商店页在存在 pending / paid 订单时设为 true：每 15 秒刷新套餐与用量，
   * 管理员开通套餐后自助页自动更新。其它 `/me` 页面不传，保持不轮询。
   */
  poll?: boolean;
}) {
  const queryClient = useQueryClient();
  const paginated = options?.nodesLimit !== undefined;
  const limit = options?.nodesLimit ?? ME_NODES_PAGE_SIZE;
  const offset = options?.nodesOffset ?? 0;
  return useQuery<MeSummary>({
    queryKey: paginated
      ? queryKeys.meSummaryPage(limit, offset)
      : queryKeys.meSummary,
    queryFn: () =>
      api.me.summary(
        paginated ? { nodesLimit: limit, nodesOffset: offset } : undefined,
      ),
    placeholderData: paginated
      ? () => {
          const full = queryClient.getQueryData<MeSummary>(
            queryKeys.meSummary,
          );
          return full ? paginateMeSummary(full, limit, offset) : undefined;
        }
      : undefined,
    staleTime: 15_000,
    refetchInterval: options?.poll ? ME_STORE_POLL_MS : false,
    refetchIntervalInBackground: false,
  });
}

/**
 * 订阅页的节点无限列表：首屏一页（100 个），底部「加载更多」按
 * `nodes_next_offset` 追加。
 *
 * `pageZero` 是 MeShell 已经拿到的分页首页。把它作为 `initialData`
 * 挂进来，首屏不会为了「第一页」再发一次同样的请求；旧后端回显
 * `nodes_limit = 0`（忽略分页参数）时整个查询关闭，页面继续用完整数组。
 */
export function useMeSummaryNodes(pageZero?: MeSummary) {
  const first = isFirstMeNodesPage(pageZero) ? pageZero : undefined;
  return useInfiniteQuery({
    queryKey: queryKeys.meSummaryNodes(ME_NODES_PAGE_SIZE),
    queryFn: ({ pageParam }) =>
      api.me.summary({
        nodesLimit: ME_NODES_PAGE_SIZE,
        nodesOffset: pageParam,
      }),
    initialPageParam: 0,
    getNextPageParam: (last) =>
      last.nodes_has_more === true &&
      typeof last.nodes_next_offset === "number"
        ? last.nodes_next_offset
        : undefined,
    initialData: first ? { pages: [first], pageParams: [0] } : undefined,
    enabled: first !== undefined,
    staleTime: 15_000,
  });
}

/** 用户自助的近 N 天流量；只统计会话用户自己的节点。 */
export function useMeTraffic(days: number) {
  return useQuery<MeTraffic>({
    queryKey: queryKeys.meTraffic(days),
    queryFn: () => api.me.traffic(days),
    enabled: days > 0,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
}

/**
 * 按节点用量（`GET /api/v1/me/node-usage?days=7`）。
 *
 * 旧后端没有该接口时 404 转成 `null`（查询成功），页面据此整张卡片不渲染，
 * 而不是给概览塞一个无意义的重试错误。其它错误照常报错。
 */
export function useMeNodeUsage(days = 7) {
  return useQuery<MeNodeUsage | null>({
    queryKey: queryKeys.meNodeUsage(days),
    queryFn: async () => {
      try {
        return await api.me.nodeUsage(days);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    enabled: days > 0,
    retry: false,
    staleTime: 60_000,
  });
}

/**
 * 按节点的服务器状态（`GET /api/v1/me/node-status`）。
 *
 * 与摘要同一套可渲染节点。旧后端 404 / 网络失败时不重试，节点磁贴的
 * 状态行统一显示 `—`，不会把整张节点卡拉进错误态。
 */
export function useMeNodeStatus() {
  return useQuery<MeNodeStatusResponse>({
    queryKey: queryKeys.meNodeStatus,
    queryFn: api.me.nodeStatus,
    retry: false,
    staleTime: 30_000,
  });
}

/** 用户自己的转发日表（近 N 天）；只读，后端只按会话用户过滤。 */
export function useMyForwardUsage(days: number) {
  return useQuery<MeForwardUsage>({
    queryKey: queryKeys.meForwardUsage(days),
    queryFn: () => api.me.forwardTraffic(days),
    enabled: days > 0,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    retry: false,
  });
}

/** 自己的断流 / 恢复事件；后端按 `user_id` 过滤，前端不再筛。 */
export function useMeEvents(limit: number) {
  return useQuery<EnforcementEvent[]>({
    queryKey: queryKeys.meEvents(limit),
    queryFn: async () => (await api.me.events(limit)).items,
    enabled: limit > 0,
    staleTime: 30_000,
    retry: false,
  });
}

/** 自己最近的订阅拉取记录；`last_fetched_at` 与 `items` 一起返回。 */
export function useSubscriptionFetches(
  limit = SUBSCRIPTION_FETCHES_LIMIT,
) {
  return useQuery<SubscriptionFetchesResponse>({
    queryKey: queryKeys.meSubscriptionFetches(limit),
    queryFn: () => api.me.subscriptionFetches(limit),
    staleTime: 30_000,
    retry: false,
  });
}

/** 自己的登录明细；后端按会话用户过滤，最新在前。 */
export function useLoginHistory(limit = LOGIN_HISTORY_LIMIT) {
  return useQuery<LoginHistoryResponse>({
    queryKey: queryKeys.meLoginHistory(limit),
    queryFn: () => api.me.loginHistory(limit),
    staleTime: 30_000,
    retry: false,
  });
}

/**
 * 订阅泄露预警（`GET /api/v1/me/security/subscription-alert`）。
 *
 * 预警是增强信息：旧后端没有该接口时 404，直接当「无预警」处理，
 * 不重试、不阻塞账户动态卡。只有 `suspected === true` 时才渲染提示条。
 */
export function useSubscriptionAlert() {
  return useQuery<SubscriptionAlert>({
    queryKey: queryKeys.meSubscriptionAlert,
    queryFn: api.me.subscriptionAlert,
    retry: false,
    staleTime: 30_000,
  });
}

/**
 * 用户通知 Bot：绑定状态 + 四类开关。
 *
 * 404 表示旧后端还没有这组接口，卡片直接不渲染，不当作错误展示。
 */
export function useMeTelegram() {
  return useQuery<MeTelegram>({
    queryKey: queryKeys.meTelegram,
    queryFn: api.me.telegram.get,
    retry: false,
    staleTime: 30_000,
  });
}

/** 生成 10 分钟、单次使用的绑定码；locale 决定 Bot 回执语言。 */
export function useTelegramBindCode() {
  return useMutation<TelegramBindCode, Error, { locale: string }>({
    mutationFn: ({ locale }) => api.me.telegram.bindCode(locale),
  });
}

/** 解绑：成功后刷新绑定卡，页面回到「连接 Telegram」状态。 */
export function useUnbindTelegram() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: api.me.telegram.unbind,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.meTelegram });
    },
  });
}

interface TelegramPrefsContext {
  /** 本次切换的类型。 */
  kind: TelegramPrefKind;
  /** 本次切换前该类型的值；回滚只恢复这一类。 */
  previous: boolean;
}

/**
 * 切换一类通知。
 *
 * 乐观更新缓存让开关立刻响应；失败时**只回滚本次切换的那一类**，成功后也只
 * 合并本次类型的权威值。不同通知类型并发切换时（即使 onMutate 先于串行的
 * mutationFn 执行）不会互相覆盖或把已成功 / 失败的其它类型回滚到旧快照。
 * 同一组 PATCH 通过 `scope` 串行执行（也覆盖同一类型的快速连点）。
 */
export function useUpdateTelegramPrefs() {
  const queryClient = useQueryClient();
  return useMutation<
    TelegramPrefsResponse,
    Error,
    { kind: TelegramPrefKind; enabled: boolean },
    TelegramPrefsContext
  >({
    // 同一组 PATCH 串行执行，避免响应乱序；乐观值 / 回滚按 kind 隔离，
    // 即使多个 onMutate 在第一个请求完成前就先后执行也不会互相覆盖。
    scope: { id: "me-telegram-prefs" },
    mutationFn: ({ kind, enabled }) =>
      api.me.telegram.updatePrefs(kind, enabled),
    onMutate: async ({ kind, enabled }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.meTelegram });
      const previous = queryClient.getQueryData<MeTelegram>(
        queryKeys.meTelegram,
      );
      const previousValue = previous?.prefs[kind] === true;
      if (previous) {
        queryClient.setQueryData<MeTelegram>(queryKeys.meTelegram, {
          ...previous,
          prefs: nextTelegramPrefs(previous.prefs, kind, enabled),
        });
      }
      return { kind, previous: previousValue };
    },
    onError: (_error, _variables, context) => {
      if (!context) return;
      // 只回滚本类：其它类型的乐观更新或已成功结果保持不变。
      queryClient.setQueryData<MeTelegram>(queryKeys.meTelegram, (current) =>
        current
          ? {
              ...current,
              prefs: nextTelegramPrefs(
                current.prefs,
                context.kind,
                context.previous,
              ),
            }
          : current,
      );
    },
    onSuccess: (payload, { kind }) => {
      // 只合并本类的服务端权威值，不能整份覆盖（会抹掉其它在途切换的乐观值）。
      queryClient.setQueryData<MeTelegram>(queryKeys.meTelegram, (current) =>
        current
          ? {
              ...current,
              prefs: nextTelegramPrefs(
                current.prefs,
                kind,
                payload.prefs[kind] === true,
              ),
            }
          : current,
      );
    },
  });
}

/**
 * 一键防护：先退出其他设备，再重置订阅链接。
 *
 * 两步必须按顺序串行（`runOneClickProtect`）；第二步失败时第一步已经生效，
 * 所以错误路径也要刷新会话列表，不能只报错不改 UI。
 */
export function useOneClickProtect() {
  const queryClient = useQueryClient();
  return useMutation<OneClickProtectResult, Error, void>({
    mutationFn: () =>
      runOneClickProtect({
        revokeOthers: () => api.sessions.revokeOthers(),
        resetSubscription: () => api.me.resetSubscription(),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessions });
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.meSubscriptionAlert,
      });
    },
    onError: () => {
      // revoke 可能已经成功、reset 才失败：会话列表必须重新拉一次。
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessions });
    },
  });
}

/** 登录设备（会话）列表；踢设备后只失效这一份数据。 */
export function useSessions() {
  return useQuery<LoginSession[]>({
    queryKey: queryKeys.sessions,
    queryFn: async () => (await api.sessions.list()).items,
    staleTime: 15_000,
  });
}

/** 踢掉一条会话；被踢的是当前会话时调用方负责跳登录页。 */
export function useRevokeSession() {
  const queryClient = useQueryClient();
  return useMutation<RevokeSessionResponse, Error, string>({
    mutationFn: (id) => api.sessions.revoke(id),
    // 等列表真正刷新完再结束 mutation：成功 toast 出现时，
    // 被退出的设备已经从列表里消失，不会闪回旧数据。
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.sessions });
    },
  });
}

/** 管理员查看某用户的会话；对话框关闭时 `enabled=false` 不请求。 */
export function useUserSessions(userId: string, enabled = true) {
  return useQuery<LoginSession[]>({
    queryKey: queryKeys.userSessions(userId),
    queryFn: async () => (await api.sessions.adminList(userId)).items,
    enabled: enabled && userId.length > 0,
    staleTime: 10_000,
    retry: false,
  });
}

/** 管理员踢掉某用户的一条会话。 */
export function useAdminRevokeSession(userId: string) {
  const queryClient = useQueryClient();
  return useMutation<RevokeSessionResponse, Error, string>({
    mutationFn: (sessionId) => api.sessions.adminRevoke(userId, sessionId),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.userSessions(userId),
      });
      void queryClient.invalidateQueries({ queryKey: ["audit"] });
    },
  });
}

/** 重置自己的订阅短码：成功后 summary 与事件缓存都要刷新。 */
export function useResetSubscription() {
  const queryClient = useQueryClient();

  return useMutation<ResetSubscriptionResponse, Error, void>({
    mutationFn: () => api.me.resetSubscription(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
      // 重置后泄露预警的统计已经过期；重新拉一次，必要时收起警示条。
      void queryClient.invalidateQueries({
        queryKey: queryKeys.meSubscriptionAlert,
      });
    },
  });
}

/** 新建 / PATCH 的响应可能是 `{ forward }`、`{ item }` 或 item 本身。 */
function createdMyForward(
  response: Partial<MeForward> & {
    forward?: MeForward;
    item?: MeForward;
  },
): MeForward | null {
  if (response.forward) return response.forward;
  if (response.item) return response.item;
  return typeof response.id === "string" ? (response as MeForward) : null;
}

/** 用户自助转发列表：`items` + 配额 + 可用服务器（旧后端可能没有后者）。 */
export function useMyForwards() {
  return useQuery<MeForwardsResponse>({
    queryKey: queryKeys.myForwards,
    queryFn: api.me.forwards.list,
    staleTime: 10_000,
    retry: false,
  });
}

export function useCreateMyForward() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<MeForward | null, Error, CreateMeForwardInput>({
    mutationFn: async (input) =>
      createdMyForward(
        await trackApplyRequest(
          applyWatch,
          () => api.me.forwards.create(input),
          input.server_id,
        ),
      ),
    onSuccess: (created) => {
      // 先本地插入，成功对话框能立即拿到入口地址；随后再拉权威值。
      if (created) {
        queryClient.setQueryData<MeForwardsResponse>(
          queryKeys.myForwards,
          (previous) =>
            previous
              ? {
                  ...previous,
                  items: [
                    created,
                    ...previous.items.filter((item) => item.id !== created.id),
                  ],
                  quota: {
                    ...previous.quota,
                    used: Math.min(
                      previous.quota.used + 1,
                      previous.quota.limit,
                    ),
                  },
                }
              : previous,
        );
      }
      void queryClient.invalidateQueries({
        queryKey: queryKeys.myForwards,
      });
    },
  });
}

export function useUpdateMyForward() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();
  const queryKey = queryKeys.myForwards;

  return useMutation<
    MeForward | null,
    Error,
    { id: string; enabled?: boolean; count_traffic?: boolean },
    { previous?: MeForwardsResponse }
  >({
    mutationFn: async ({ id, enabled, count_traffic }) =>
      createdMyForward(
        await trackApplyRequest(applyWatch, () =>
          api.me.forwards.update(id, { enabled, count_traffic }),
        ),
      ),
    onMutate: async ({ id, enabled, count_traffic }) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<MeForwardsResponse>(queryKey);
      if (previous) {
        queryClient.setQueryData<MeForwardsResponse>(queryKey, {
          ...previous,
          items: previous.items.map((item) =>
            item.id === id
              ? {
                  ...item,
                  ...(enabled !== undefined ? { enabled } : {}),
                  ...(count_traffic !== undefined ? { count_traffic } : {}),
                }
              : item,
          ),
        });
      }
      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKey, context.previous);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey });
    },
  });
}

export function useDeleteMyForward() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) =>
      trackApplyRequest(applyWatch, () => api.me.forwards.remove(id)),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.myForwards,
      });
    },
  });
}

/** 用户自助建链列表：`items` + 配额。 */
export function useMyChains() {
  return useQuery<MeChainsResponse>({
    queryKey: queryKeys.myChains,
    queryFn: api.me.chains.list,
    staleTime: 10_000,
    retry: false,
  });
}

/** 当前套餐允许使用的链模板（含服务器名）；配额为 0 时 items 为空。 */
export function useMyChainTemplates() {
  return useQuery<MeChainTemplatesResponse>({
    queryKey: queryKeys.myChainTemplates,
    queryFn: api.me.chainTemplates,
    staleTime: 10_000,
    retry: false,
  });
}

export function useCreateMyChain() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<MeChain, Error, CreateMeChainInput>({
    mutationFn: async (input) =>
      (await trackApplyRequest(applyWatch, () => api.me.chains.create(input))).chain,
    onSuccess: () => {
      // 列表与模板配额都要刷新：新链会让 used 加一，模板列表里的配额快照
      // 也由同一个 used 计算。
      void queryClient.invalidateQueries({ queryKey: queryKeys.myChains });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.myChainTemplates,
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
    },
  });
}

export function useUpdateMyChain() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<
    MeChain,
    Error,
    { id: string; input: UpdateMeChainInput }
  >({
    mutationFn: async ({ id, input }) =>
      (
        await trackApplyRequest(applyWatch, () => api.me.chains.update(id, input))
      ).chain,
    onSuccess: () => {
      // 启用会重新分配端口、停用会让列表显示「已停用」：两处配额快照都要刷新。
      void queryClient.invalidateQueries({ queryKey: queryKeys.myChains });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.myChainTemplates,
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
    },
  });
}

export function useDeleteMyChain() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) => trackApplyRequest(applyWatch, () => api.me.chains.remove(id)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.myChains });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.myChainTemplates,
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
    },
  });
}

/**
 * 面板设置（管理员）。
 *
 * 后端接口可能尚未上线：不重试，由设置页把 404 兜底成中文并给「重试」按钮。
 */
/**
 * API Token 管理：列表只返回元数据；明文只在创建 mutation 的返回值里出现。
 */
export function useApiTokens() {
  return useQuery<ApiTokenRow[]>({
    queryKey: queryKeys.apiTokens,
    queryFn: async () => (await api.apiTokens.list()).items,
    retry: false,
    staleTime: 10_000,
  });
}

export function useCreateApiToken() {
  const queryClient = useQueryClient();
  return useMutation<CreateApiTokenResponse, Error, CreateApiTokenInput>({
    mutationFn: api.apiTokens.create,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.apiTokens });
    },
  });
}

export function useRevokeApiToken() {
  const queryClient = useQueryClient();
  return useMutation<{ ok: true; changed: boolean }, Error, string>({
    mutationFn: api.apiTokens.revoke,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.apiTokens });
    },
  });
}

export function useRevokeUnownedApiTokens() {
  const queryClient = useQueryClient();
  return useMutation<{ ok: true; changed: number }, Error, void>({
    mutationFn: () => api.apiTokens.revokeUnowned(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.apiTokens });
    },
  });
}

export function useSettings(options: { enabled?: boolean } = {}) {
  return useQuery<Settings>({
    queryKey: queryKeys.settings,
    queryFn: async () => {
      const response = await api.settings.get();
      // 秘密解不开时后端仍返回 200；把顶层 secret_errors 合并到 items，
      // 页面不必区分「响应」和「设置值」两种形状。
      return { ...response.items, secret_errors: response.secret_errors };
    },
    enabled: options.enabled ?? true,
    retry: false,
    staleTime: 60_000,
  });
}

/**
 * P17：版本更新状态。
 *
 * 侧栏圆点与设置页卡片共用同一份缓存；非管理员传 `enabled: false`，
 * 避免普通用户登录后就打一个 403。
 */
export function useUpdates(enabled = true) {
  return useQuery<UpdatesResponse>({
    queryKey: queryKeys.updates,
    queryFn: api.updates.get,
    enabled,
    retry: false,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
}

/**
 * P17：立即检测。返回值就是新的权威状态，直接覆盖缓存，
 * 侧栏圆点与设置页卡片同时刷新。
 */
export function useCheckUpdates() {
  const queryClient = useQueryClient();

  return useMutation<UpdatesResponse, Error, void>({
    mutationFn: api.updates.check,
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.updates, data);
    },
  });
}

export function useUpdateSettings() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<Settings, Error, UpdateSettingsInput>({
    mutationFn: async (input) => {
      // 设置写响应目前不带 apply 字段；仍统一走 track 以接收未来 / 后端的
      // warnings（非空时由全局 ApplyPendingNotice 展示，不当作失败）。
      const response = await trackApplyRequest(applyWatch, () =>
        api.settings.patch(input),
      );
      return { ...response.items, secret_errors: response.secret_errors };
    },
    onSuccess: (items) => {
      // PATCH 的返回值就是权威值：直接覆盖缓存，页面再用它 reset 表单。
      queryClient.setQueryData(queryKeys.settings, items);
      // 面板名称（health，侧栏品牌 / 文档标题）与对外信息（联系方式 / 公告）
      // 都可能刚被改过；派生缓存必须一起失效，不能等 staleTime 过期。
      invalidateQueryKeys(queryClient, [
        queryKeys.health,
        queryKeys.publicSite,
      ]);
    },
  });
}

/**
 * 重置内部订阅派生 secret（仅管理员）。
 *
 * 代价是所有已派生凭据失效，所以成功后必须让设置页与 `/me` 的缓存一起
 * 失效：设置页会重新 GET 并收起恢复卡；`/me` 摘要会触发后端「首次使用
 * 重新生成」，从 503 恢复。旧后端 404 由调用方识别并降级，不在这里吞掉。
 */
export function useResetSubscriptionSecret() {
  const queryClient = useQueryClient();

  return useMutation<ResetSubscriptionSecretResponse, Error, void>({
    mutationFn: () => api.settings.resetSubscriptionSecret(),
    onSuccess: () => {
      invalidateQueryKeys(queryClient, [
        queryKeys.settings,
        // `["me"]` 前缀覆盖 summary / traffic / 订阅相关查询。
        queryKeys.me,
        // 重置不直接改 panel_name，但设置写入后统一让面板名称缓存重新对账。
        queryKeys.health,
      ]);
    },
  });
}

/**
 * P13：发送告警测试消息。
 *
 * 只负责请求；结果在卡片里用 `normalizeAlertTestResults` 归一化，
 * 避免把纯前端逻辑带进入口 chunk（设置页是懒加载的）。
 */
export function useTestAlerts() {
  return useMutation<AlertTestResponse, Error, void>({
    mutationFn: api.alerts.test,
  });
}

/**
 * P7：备份信息（当前库大小 + 是否有待恢复文件）。
 *
 * 后端可能暂时 404：不重试，由备份卡片展示中文错误态与「重试」。
 */
export function useBackupInfo() {
  return useQuery<BackupInfo>({
    queryKey: queryKeys.backupInfo,
    queryFn: api.backup.info,
    retry: false,
    staleTime: 15_000,
  });
}

/**
 * 异地备份（WebDAV）状态：上次成功/失败、错误与最近文件。
 *
 * 后端可能暂时 404（旧版本）：不重试，由卡片展示错误态与「重试」。
 */
export function useRemoteBackupStatus() {
  return useQuery<RemoteBackupStatus>({
    queryKey: queryKeys.remoteBackup,
    queryFn: api.backup.remote.status,
    retry: false,
    staleTime: 15_000,
  });
}

/** 测试已保存的 WebDAV 配置；失败是业务结果，不抛错。 */
export function useTestRemoteBackup() {
  return useMutation<RemoteBackupTestResult, Error, void>({
    mutationFn: api.backup.remote.test,
  });
}

/** 立即生成并上传一次备份；成功后刷新状态与文件列表。 */
export function useRunRemoteBackup() {
  const queryClient = useQueryClient();

  return useMutation<RemoteBackupRunResult, Error, void>({
    mutationFn: api.backup.remote.run,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.remoteBackup });
    },
  });
}

/**
 * P7：上传备份并安排恢复。
 *
 * 后端只保证 `restart_required`，所以先用文件大小乐观写入 pending，
 * 让卡片立即切到「已就绪」；info 刷新后再用后端的上传时间覆盖。
 * `force` 只在 key_mismatch 后由管理员二次确认传入。
 */
export interface RestoreBackupVariables {
  file: File;
  force?: boolean;
  /** 已有待恢复备份时，管理员确认覆盖后为 true（后端 4A 起支持）。 */
  overwrite?: boolean;
}

export function useRestoreBackup() {
  const queryClient = useQueryClient();

  return useMutation<RestoreBackupResponse, Error, RestoreBackupVariables>({
    mutationFn: ({ file, force, overwrite }) =>
      api.backup.restore(file, { force, overwrite }),
    onSuccess: (result, { file }) => {
      if (result.restart_required) {
        queryClient.setQueryData<BackupInfo>(
          queryKeys.backupInfo,
          (current) =>
            current
              ? {
                  ...current,
                  pending: result.pending ?? {
                    uploaded_at: Math.floor(Date.now() / 1_000),
                    bytes: file.size,
                  },
                }
              : current,
        );
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.backupInfo });
    },
  });
}

/** P7：取消待恢复；先清掉缓存里的 pending，再等 info 的权威值。 */
export function useCancelRestore() {
  const queryClient = useQueryClient();

  return useMutation<{ ok: true }, Error, void>({
    mutationFn: api.backup.cancelRestore,
    onSuccess: () => {
      queryClient.setQueryData<BackupInfo>(queryKeys.backupInfo, (current) =>
        current ? { ...current, pending: null } : current,
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.backupInfo });
    },
  });
}

/**
 * 修改当前登录用户的密码。
 *
 * 后端会吊销该用户的其它会话、保留当前这条；所以成功后不跳登录，
 * 但缓存里属于旧密码时期的业务数据一律作废（保留 `me`，避免整屏闪回验证会话）。
 */
export function useChangePassword() {
  const queryClient = useQueryClient();

  return useMutation<{ ok: true }, Error, ChangePasswordInput>({
    mutationFn: (input) => api.me.changePassword(input),
    onSuccess: () => {
      // 旧密码时期的业务缓存一律作废；保留 `me` 命名空间（会话与本人自助数据），
      // 避免清空后整屏闪回「正在验证会话」。
      queryClient.removeQueries({
        predicate: (query) => query.queryKey[0] !== queryKeys.me[0],
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
    },
  });
}

/**
 * 服务器列表。
 *
 * 默认在 `enabled` 时自动刷新（见 `lib/serverRefresh.ts`）：
 * - 有离线 / 从未上线的服务器（例如刚创建、等待 Agent 首次心跳）→ 5 秒；
 * - 全部在线 → 15 秒，仍能及时发现掉线 / 服务异常 / 恢复；
 * - 有「已下发但未收敛」的 Agent 升级 → 15 秒（沿用原升级轮询）。
 *
 * 多个页面共享同一个 query key，不会各自多打请求。`options.poll: false`
 * 关闭默认状态轮询，只保留 apply / 升级轮询（全局 ApplyPendingWatcher 用，
 * 避免管理员停在设置 / 用户等页面时也每 15 秒拉一次服务器列表）。
 */
export function useServers(
  applyPollMs?: number,
  enabled = true,
  options: { poll?: boolean } = {},
) {
  return useQuery<Server[]>({
    queryKey: queryKeys.servers,
    queryFn: async () => (await api.servers()).items,
    // 普通用户没有 /servers 权限：apply 等待组件不能替他们发这个请求。
    enabled,
    staleTime: 5_000,
    // 写接口返回 apply_pending 后，调用方传 applyPollMs 继续轮询到该版本
    // 成功 / 失败 / 超时，不能静默；其余情况按离线 / 在线状态自动刷新。
    refetchInterval: (query) =>
      serverRefetchInterval(query.state.data, {
        applyPollMs,
        poll: options.poll,
      }),
    refetchIntervalInBackground: false,
  });
}

/**
 * 管理端服务器趋势：当前 range 的全部序列。
 *
 * - 抽屉关闭时 `enabled=false`，不在列表页空拉指标；
 * - `staleTime: 0`：切回一个之前看过的 range 也会重新请求，保证「切换
 *   range 重新请求」；切 tab 不改变 key，因此不会重复请求；
 * - 失败不重试，把错误交给抽屉里的重试按钮，避免后台静默连刷。
 */
export function useServerMetrics(
  serverId: string,
  range: MetricRange,
  enabled = true,
) {
  return useQuery<ServerMetrics>({
    queryKey: queryKeys.serverMetrics(serverId, range),
    queryFn: () => api.serverMetrics(serverId, range),
    enabled: enabled && serverId.length > 0,
    staleTime: 0,
    retry: false,
  });
}

/** P4：修改服务器设置（目前只有「允许下发升级」）。 */
export function useUpdateServer() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<
    Server,
    Error,
    { id: string; input: UpdateServerInput }
  >({
    mutationFn: async ({ id, input }) => {
      // 服务器 PATCH 在影响期望态字段时返回 applied / apply_pending /
      // apply_error。以前只取 `.server` 会把下发结果直接丢掉；统一交给
      // apply watcher 跟踪并在全局提示里显示。
      const response = await trackApplyRequest(
        applyWatch,
        () => api.updateServer(id, input),
        id,
      );
      return response.server;
    },
    onSuccess: (server) => {
      // PATCH 返回完整 server：合并进缓存，避免列表短暂闪回旧开关。
      queryClient.setQueryData<Server[]>(queryKeys.servers, (current) =>
        current?.map((item) =>
          item.id === server.id ? { ...item, ...server } : item,
        ),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
    },
  });
}

/** 删除服务器；成功后刷新列表，调用方负责清理本地选择状态。 */
export function useDeleteServer() {
  const queryClient = useQueryClient();

  return useMutation<{ ok: boolean }, Error, { id: string }>({
    mutationFn: async ({ id }) => api.deleteServer(id),
    onSuccess: (_result, { id }) => {
      queryClient.setQueryData<Server[]>(queryKeys.servers, (current) =>
        current?.filter((server) => server.id !== id),
      );
      // 除了服务器列表，节点 / 公开状态白名单 / 证书也可能继续引用已删除
      // 的服务器，统一失效：
      // - allNodes：套餐节点范围选择器（30s stale）；
      // - nodes(id)：这台服务器的节点列表；
      // - publicStatusServers / publicStatus：公开页白名单与快照（30s stale）；
      // - certificates：证书引用计数。
      invalidateQueryKeys(queryClient, [
        queryKeys.servers,
        queryKeys.allNodes,
        queryKeys.nodes(id),
        queryKeys.publicStatusServers,
        queryKeys.publicStatus,
        queryKeys.certificates,
      ]);
    },
  });
}

/**
 * 重置服务器的配对 token。
 *
 * 旧 token 立即失效，已安装的 Agent 会断开；成功后刷新列表，
 * 让新的一次性安装命令与后端状态对齐。
 */
export function useResetServerToken() {
  const queryClient = useQueryClient();

  return useMutation<ResetServerTokenResponse, Error, { id: string }>({
    mutationFn: async ({ id }) => api.resetServerToken(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
    },
  });
}

/**
 * P4：单台服务器的升级历史。
 *
 * 后端可能暂时 404：不重试，由 Dialog 展示可重试的中文错误态；
 * 有 pending 记录时每 15 秒刷新，直到出现 succeeded / failed。
 */
export function useAgentUpgrades(serverId: string, enabled = true) {
  return useQuery<AgentUpgrade[]>({
    queryKey: queryKeys.agentUpgrades(serverId),
    queryFn: async () => (await api.agentUpgrades.list(serverId)).items,
    enabled: Boolean(serverId) && enabled,
    staleTime: 5_000,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.some((item) => item.status === "pending")
        ? AGENT_UPGRADE_POLL_MS
        : false,
  });
}

/** P4：下发 Agent 升级；成功后立刻在列表上标出目标版本，让轮询启动。 */
export function useTriggerAgentUpgrade(serverId: string) {
  const queryClient = useQueryClient();

  return useMutation<AgentUpgrade, Error, AgentUpgradeInput>({
    mutationFn: async (input) =>
      (await api.agentUpgrades.create(serverId, input)).upgrade,
    onSuccess: (upgrade, input) => {
      const target = upgrade.to_version || input.version;
      if (target) {
        // 不立刻 invalidate：后端刚写入时列表可能还没读到目标版本，
        // 过早刷新会把乐观标记冲掉、让轮询停掉。等 15 秒后的轮询取权威值。
        queryClient.setQueryData<Server[]>(queryKeys.servers, (current) =>
          current?.map((server) =>
            server.id === serverId
              ? { ...server, agent_target_version: target }
              : server,
          ),
        );
      } else {
        void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
      }
      void queryClient.invalidateQueries({
        queryKey: queryKeys.agentUpgrades(serverId),
      });
    },
  });
}

/**
 * 取消某台服务器待处理的 Agent 升级（后端 4B：`POST /servers/{id}/upgrade/cancel`）。
 *
 * 取消只停止待处理升级并清空 `agent_target_version`，不卸载当前版本。
 * 成功后立即清掉服务器卡片上的「待升级」标记，并刷新升级历史与批次缓存；
 * 没有 pending 时后端幂等返回 `{ cancelled: false }`，同样按成功处理。
 */
export function useCancelAgentUpgrade(serverId: string) {
  const queryClient = useQueryClient();

  return useMutation<{ cancelled: boolean }, Error, void>({
    mutationFn: async () => api.agentUpgrades.cancel(serverId),
    onSuccess: () => {
      // 先本地清掉目标版本，避免列表短暂闪回「待升级」。
      queryClient.setQueryData<Server[]>(queryKeys.servers, (current) =>
        current?.map((server) =>
          server.id === serverId
            ? { ...server, agent_target_version: null }
            : server,
        ),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.agentUpgrades(serverId),
      });
      // 批次列表与批次详情都可能引用被取消的这条升级。
      void queryClient.invalidateQueries({
        queryKey: ["agent-upgrade-batches"],
      });
      void queryClient.invalidateQueries({
        queryKey: ["agent-upgrade-batch"],
      });
    },
  });
}

/**
 * P5：批量升级批次列表，按创建时间倒序。
 *
 * 后端可能暂时 404：不重试，由进度面板展示可重试的中文错误态。
 */
export function useAgentUpgradeBatches(limit = 20, enabled = true) {
  return useQuery<AgentUpgradeBatch[]>({
    queryKey: queryKeys.agentUpgradeBatches(limit),
    queryFn: async () => (await api.agentUpgradeBatches.list(limit)).items,
    enabled,
    staleTime: 5_000,
    retry: false,
  });
}

/**
 * P5：单批次详情（批次 + 每台结果）。
 *
 * 批次还在 running、或还有 queued/running 的服务器时每 5 秒刷新一次；
 * 批次与所有服务器都进入终态后自动停止轮询。
 */
export function useAgentUpgradeBatch(batchId: string, enabled = true) {
  return useQuery<AgentUpgradeBatchDetail>({
    queryKey: queryKeys.agentUpgradeBatch(batchId),
    queryFn: () => api.agentUpgradeBatches.get(batchId),
    enabled: Boolean(batchId) && enabled,
    staleTime: 1_000,
    retry: false,
    refetchInterval: (query) => {
      const detail = query.state.data;
      if (!detail) return false;
      return shouldPollAgentBatch(detail.batch.status, detail.items)
        ? AGENT_BATCH_POLL_MS
        : false;
    },
  });
}

/** P5：创建批次；只返回批次本身，进度面板打开后自行拉详情。 */
export function useCreateAgentUpgradeBatch() {
  const queryClient = useQueryClient();

  return useMutation<
    AgentUpgradeBatch,
    Error,
    CreateAgentUpgradeBatchInput
  >({
    mutationFn: async (input) =>
      (await api.agentUpgradeBatches.create(input)).batch,
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["agent-upgrade-batches"],
      });
      // 升级流水要等 runner 触发后才写回目标版本，先刷新一次列表，
      // 让已经有目标版本的服务器立刻进入 15 秒轮询。
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
    },
  });
}

/** P5：取消批次；剩余排队项由后端标记为 cancelled。 */
export function useCancelAgentUpgradeBatch(batchId: string) {
  const queryClient = useQueryClient();

  return useMutation<AgentUpgradeBatch, Error, void>({
    mutationFn: async () => (await api.agentUpgradeBatches.cancel(batchId)).batch,
    onSuccess: (batch) => {
      // 立刻用返回的批次覆盖详情，让按钮和状态条不用等下一次轮询。
      queryClient.setQueryData<AgentUpgradeBatchDetail>(
        queryKeys.agentUpgradeBatch(batchId),
        (current) => (current ? { ...current, batch } : current),
      );
      void queryClient.invalidateQueries({
        queryKey: ["agent-upgrade-batches"],
      });
    },
  });
}

export function useCreateServer() {
  const queryClient = useQueryClient();

  return useMutation<CreateServerResponse, Error, CreateServerInput>({
    mutationFn: api.createServer,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
    },
  });
}

/** 断流 / 恢复事件（含计数），按条数取最新记录；筛选在页面内完成。 */
export function useEnforcementEvents(
  limit: number,
  status: EnforcementEventStatus = "applied",
) {
  return useQuery<EnforcementEventsResponse>({
    queryKey: queryKeys.enforcementEvents(limit, status),
    queryFn: async () => api.enforcement.events(limit, status),
    enabled: limit > 0,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
}

/** 清理断流 / 恢复历史；`days = null` 表示全部。 */
export function useCleanupEnforcementEvents() {
  const queryClient = useQueryClient();

  return useMutation<CleanupEnforcementEventsResponse, Error, number | null>({
    mutationFn: (days) => api.enforcement.cleanup(days),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["enforcement"] });
      // 审计页也会多一条 event.cleanup。
      void queryClient.invalidateQueries({ queryKey: ["audit"] });
    },
  });
}

/** 批量续期所有已过期套餐实例；成功后概览告警与用户套餐视图都要刷新。 */
export function useBatchRenewUserPackages() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<BatchRenewExpiredResponse, Error, number>({
    mutationFn: (days) =>
      trackApplyRequest(applyWatch, () => api.batchRenewUserPackages(days)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.statsOverview });
      void queryClient.invalidateQueries({ queryKey: ["overview"] });
      void queryClient.invalidateQueries({ queryKey: ["users"] });
      void queryClient.invalidateQueries({ queryKey: ["user"] });
      invalidateSubscriptionViews(queryClient);
    },
  });
}

/**
 * 概览「超额用户」预检人数。
 *
 * 只在对话框打开时请求；每次打开都重新取，避免拿旧数量去确认一次破坏性操作。
 */
export function useOverQuotaUserCount(enabled: boolean) {
  return useQuery<OverQuotaUserCountResponse>({
    queryKey: queryKeys.overQuotaUsers,
    queryFn: api.overQuotaUserCount,
    enabled,
    staleTime: 0,
  });
}

/** 停用所有当前超额用户；成功后用户、订阅与概览相关缓存都要失效。 */
export function useBatchDisableOverQuotaUsers() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<BatchDisableOverQuotaResponse, Error, void>({
    mutationFn: () =>
      trackApplyRequest(applyWatch, () => api.batchDisableOverQuotaUsers()),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.statsOverview });
      void queryClient.invalidateQueries({ queryKey: ["overview"] });
      void queryClient.invalidateQueries({ queryKey: ["users"] });
      void queryClient.invalidateQueries({ queryKey: ["user"] });
      // 停用会移除节点凭据，断流记录与审计都会多出新行。
      void queryClient.invalidateQueries({ queryKey: ["enforcement"] });
      void queryClient.invalidateQueries({ queryKey: ["audit"] });
      invalidateSubscriptionViews(queryClient);
    },
  });
}

/**
 * 审计日志：服务端筛选 + `(created_at, id)` 稳定游标分页（「加载更多」）。
 *
 * `queryKey` 包含全部筛选条件，所以切换分类 / 操作者 / 对象 / 每页条数时
 * 会得到一条全新的查询，列表从第一页重新开始。
 */
export function useAuditLog(query: AuditListQuery) {
  return useInfiniteQuery({
    queryKey: queryKeys.auditLog(query),
    queryFn: ({ pageParam }) => api.audit.list({ ...query, before: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.next_before ?? undefined,
    enabled: query.limit > 0,
    staleTime: 15_000,
  });
}

/**
 * 管理员维护的规则模板列表。
 *
 * 后端可能暂时 404：这里不重试，由页面展示中文错误态与「重试」；
 * 订阅页的下拉在拿不到列表时保持禁用，链接回落到默认模板。
 */
export function useRuleTemplates() {
  return useQuery<RuleTemplate[]>({
    queryKey: queryKeys.ruleTemplates,
    queryFn: async () => (await api.ruleTemplates.list()).items,
    staleTime: 30_000,
    retry: false,
  });
}

/** 增删改都只影响 `["rule-templates"]`，不动用户、套餐等无关缓存。 */
function invalidateRuleTemplates(
  queryClient: ReturnType<typeof useQueryClient>,
) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.ruleTemplates });
  invalidateStatsOverview(queryClient);
}

export function useCreateRuleTemplate() {
  const queryClient = useQueryClient();

  return useMutation<RuleTemplate, Error, CreateRuleTemplateInput>({
    mutationFn: async (input) =>
      (await api.ruleTemplates.create(input)).template,
    onSuccess: () => invalidateRuleTemplates(queryClient),
  });
}

export function useUpdateRuleTemplate() {
  const queryClient = useQueryClient();

  return useMutation<
    RuleTemplate,
    Error,
    { id: string; input: UpdateRuleTemplateInput }
  >({
    mutationFn: async ({ id, input }) =>
      (await api.ruleTemplates.update(id, input)).template,
    onSuccess: () => invalidateRuleTemplates(queryClient),
  });
}

export function useDeleteRuleTemplate() {
  const queryClient = useQueryClient();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) => api.ruleTemplates.remove(id),
    onSuccess: () => invalidateRuleTemplates(queryClient),
  });
}

export function useSubscriptionTemplates() {
  return useQuery<SubscriptionTemplate[]>({
    queryKey: queryKeys.subscriptionTemplates,
    queryFn: async () => (await api.subscriptionTemplates.list()).items,
    staleTime: 30_000,
    retry: false,
  });
}

function invalidateSubscriptionTemplates(
  queryClient: ReturnType<typeof useQueryClient>,
) {
  void queryClient.invalidateQueries({
    queryKey: queryKeys.subscriptionTemplates,
  });
  invalidateStatsOverview(queryClient);
}

export function useCreateSubscriptionTemplate() {
  const queryClient = useQueryClient();

  return useMutation<SubscriptionTemplate, Error, CreateSubscriptionTemplateInput>(
    {
      mutationFn: async (input) =>
        (await api.subscriptionTemplates.create(input)).template,
      onSuccess: () => invalidateSubscriptionTemplates(queryClient),
    },
  );
}

export function useUpdateSubscriptionTemplate() {
  const queryClient = useQueryClient();

  return useMutation<
    SubscriptionTemplate,
    Error,
    { id: string; input: UpdateSubscriptionTemplateInput }
  >({
    mutationFn: async ({ id, input }) =>
      (await api.subscriptionTemplates.update(id, input)).template,
    onSuccess: () => invalidateSubscriptionTemplates(queryClient),
  });
}

export function useDeleteSubscriptionTemplate() {
  const queryClient = useQueryClient();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) => api.subscriptionTemplates.remove(id),
    onSuccess: () => invalidateSubscriptionTemplates(queryClient),
  });
}

/** 预览不写库、不进缓存：每次调用都按当前用户/套餐与目标格式实时渲染。 */
export function usePreviewSubscriptionTemplate() {
  return useMutation<
    SubscriptionTemplatePreview,
    Error,
    { id: string; userId?: string; packageId?: string; target?: string }
  >({
    mutationFn: ({ id, userId, packageId, target }) =>
      api.subscriptionTemplates.preview(id, { userId, packageId }, target),
  });
}

/** 服务端分页上限；列表页与选择器都用它作为「一次尽量多取」的页大小。 */
const NODE_MAX_PER_PAGE = 200;

/**
 * 逐页取完某个节点列表。
 *
 * 后端把两个入口都改成默认 50 条/页后，旧调用方（路由规则、套餐节点范围、
 * 建链选择器）仍然需要「全部节点」的语义；这里按 total 翻页合并，避免
 * 节点超过一页时被静默截断。空库 / 只有一页时只发一次请求。
 */
async function fetchAllNodes<T>(
  fetchPage: (page: number, perPage: number) => Promise<Paged<T>>,
): Promise<T[]> {
  const first = await fetchPage(1, NODE_MAX_PER_PAGE);
  const items = [...first.items];
  const pages =
    first.per_page > 0 ? Math.ceil(first.total / first.per_page) : 1;
  for (let page = 2; page <= pages; page += 1) {
    const next = await fetchPage(page, NODE_MAX_PER_PAGE);
    items.push(...next.items);
    if (next.items.length === 0) break;
  }
  return items;
}

/** 单台服务器的全部节点；旧调用方（路由规则表单）仍拿到数组。 */
export function useNodes(serverId: string) {
  return useQuery<Node[]>({
    queryKey: queryKeys.nodes(serverId),
    queryFn: () =>
      fetchAllNodes((page, perPage) =>
        api.nodes(serverId, { page, perPage }),
      ),
    enabled: Boolean(serverId),
    staleTime: 5_000,
  });
}

/**
 * 节点列表页：服务端筛选 + 分页，返回 `{ items, total, page, per_page }`。
 *
 * 筛选条件进 query key，切换标签 / 地区 / 页码就是另一条查询；
 * `keepPreviousData` 让翻页和输入防抖期间不闪回骨架。
 */
export function useNodePage(serverId: string, query: NodeListQuery = {}) {
  return useQuery<Paged<Node>>({
    queryKey: [
      ...queryKeys.nodes(serverId),
      "page",
      query.tag ?? "",
      query.region ?? "",
      query.protocol ?? "",
      query.enabled ?? "any",
      query.page ?? 1,
      query.perPage ?? 50,
    ],
    queryFn: () => api.nodes(serverId, query),
    enabled: Boolean(serverId),
    // 同一台服务器内换筛选 / 翻页时保留旧数据避免闪骨架；
    // 切换服务器时不能沿用上一台的数据，否则短暂显示错误的节点。
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === serverId ? previousData : undefined,
    staleTime: 5_000,
  });
}

/**
 * 全局节点列表（管理员），套餐的节点范围选择器用。
 *
 * 后端接口可能暂时 404：这里不重试，由调用方展示中文错误与「重试」，
 * 并保证「全部节点」这类不依赖该列表的范围仍然可以保存。
 * 接口默认 50 条/页，这里按 total 逐页取完，保持「全部节点」语义。
 */
export function useAllNodes() {
  return useQuery<NodeSummary[]>({
    queryKey: queryKeys.allNodes,
    queryFn: () =>
      fetchAllNodes((page, perPage) => api.nodes.listAll({ page, perPage })),
    staleTime: 30_000,
    retry: false,
  });
}

export function useCreateNode(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<NodeWriteResponse, Error, CreateNodeInput>({
    mutationFn: (input) =>
      trackApplyRequest(applyWatch, () => api.createNode(serverId, input), serverId),
    onSuccess: () => {
      // 新节点只影响该服务器的节点列表，不碰其它缓存。
      void queryClient.invalidateQueries({
        queryKey: queryKeys.nodes(serverId),
      });
      // 套餐范围选择器读的是跨服务器的全局列表。
      void queryClient.invalidateQueries({ queryKey: queryKeys.allNodes });
      // 证书的引用数变了（删除被引用的证书会被后端拒绝），保持列表新鲜。
      void queryClient.invalidateQueries({
        queryKey: queryKeys.certificates,
      });
      // 服务器卡片 / 列表里的节点统计与生效状态跟着变。
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
    },
  });
}

export function useUpdateNode(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();
  const queryKey = queryKeys.nodes(serverId);

  return useMutation<
    NodeWriteResponse,
    Error,
    { id: string; input: UpdateNodeInput },
    { previous?: Node[] }
  >({
    mutationFn: ({ id, input }) =>
      trackApplyRequest(applyWatch, () => api.updateNode(id, input), serverId),
    onMutate: async ({ id, input }) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<Node[]>(queryKey);

      if (previous) {
        queryClient.setQueryData<Node[]>(
          queryKey,
          previous.map((node) =>
            node.id === id
              ? {
                  ...node,
                  ...(input.enabled !== undefined
                    ? { enabled: input.enabled }
                    : {}),
                  ...(input.name !== undefined ? { name: input.name } : {}),
                  ...(input.port !== undefined ? { port: input.port } : {}),
                  ...(input.config !== undefined
                    ? { config: input.config }
                    : {}),
                  ...(input.cert_id !== undefined
                    ? { cert_id: input.cert_id }
                    : {}),
                  ...(input.bandwidth_kbps !== undefined
                    ? { bandwidth_kbps: input.bandwidth_kbps }
                    : {}),
                }
              : node,
          ),
        );
      }

      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKey, context.previous);
      }
    },
    onSuccess: (result) => {
      queryClient.setQueryData<Node[]>(queryKey, (current) =>
        current?.map((item) => (item.id === result.node.id ? result.node : item)),
      );
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey });
      // 全局节点列表里的名称 / 启用状态 / 限速也跟着变。
      void queryClient.invalidateQueries({ queryKey: queryKeys.allNodes });
      // 增删节点会改变证书的引用关系。
      void queryClient.invalidateQueries({
        queryKey: queryKeys.certificates,
      });
      // 所有节点编辑（含启停）都会立刻下发新版本；版本徽标、apply 失败提示
      // 与服务器节点统计都在 servers 缓存里，必须一起失效。
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
    },
  });
}

export function useDeleteNode(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<NodeDeleteResponse, Error, string>({
    mutationFn: (id) => trackApplyRequest(applyWatch, () => api.deleteNode(id), serverId),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.nodes(serverId),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.allNodes });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.certificates,
      });
      // 删除节点会立刻下发新版本，服务器列表的版本 / 应用状态要刷新。
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
    },
  });
}

/**
 * 节点 TCPing：结果不落库，也不进 query cache——页面自己持有每行状态，
 * 保留到下次刷新。后端对同一节点 5 秒内复用结果，重复点击不会放大探测。
 */
export function useTcpingNode() {
  return useMutation<TcpingResult, Error, string>({
    mutationFn: (id) => api.tcpingNode(id),
  });
}

export function useApplyServer(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<ApplyResult, Error, void>({
    mutationFn: () =>
      trackApplyRequest(applyWatch, () => api.applyServer(serverId), serverId),
    onSuccess: (result) => {
      // 节点列表可能因 credentials 注入而变化；服务器列表的 config_version 也变了。
      void queryClient.invalidateQueries({
        queryKey: queryKeys.nodes(serverId),
      });
      // 转发规则和 Xray 配置一起随期望态下发，apply 后要重新拉运行时状态。
      void queryClient.invalidateQueries({
        queryKey: queryKeys.forwards(serverId),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
      queryClient.setQueryData<Server[]>(queryKeys.servers, (current) =>
        current?.map((server) =>
          server.id === serverId
            ? { ...server, config_version: result.config_version }
            : server,
        ),
      );
      invalidateStatsOverview(queryClient);
    },
  });
}

/**
 * 单台服务器的自定义出站。
 *
 * 后端可能暂时 404：不重试，由页面展示中文错误态与「重试」。
 */
export function useOutbounds(serverId: string) {
  return useQuery<Outbound[]>({
    queryKey: queryKeys.outbounds(serverId),
    queryFn: async () => (await api.outbounds.list(serverId)).items,
    enabled: Boolean(serverId),
    staleTime: 5_000,
    retry: false,
  });
}

/** 出站的增删改也会影响路由规则里的出站下拉与引用关系。 */
function invalidateOutboundViews(
  queryClient: ReturnType<typeof useQueryClient>,
  serverId: string,
) {
  void queryClient.invalidateQueries({
    queryKey: queryKeys.outbounds(serverId),
  });
  void queryClient.invalidateQueries({
    queryKey: queryKeys.routingRules(serverId),
  });
  invalidateStatsOverview(queryClient);
}

function applyOutboundInput(
  outbound: Outbound,
  input: UpdateOutboundInput,
): Outbound {
  return {
    ...outbound,
    ...(input.tag !== undefined ? { tag: input.tag } : {}),
    ...(input.protocol !== undefined ? { protocol: input.protocol } : {}),
    ...(input.config !== undefined ? { config: input.config } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
  };
}

export function useCreateOutbound(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<Outbound, Error, CreateOutboundInput>({
    mutationFn: async (input) => {
      const response = await trackApplyRequest(
        applyWatch,
        () => api.outbounds.create(serverId, input),
        serverId,
      );
      return response.outbound;
    },
    onSuccess: () => invalidateOutboundViews(queryClient, serverId),
  });
}

export function useUpdateOutbound(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();
  const queryKey = queryKeys.outbounds(serverId);

  return useMutation<
    Outbound,
    Error,
    { id: string; input: UpdateOutboundInput },
    { previous?: Outbound[] }
  >({
    mutationFn: async ({ id, input }) => {
      const response = await trackApplyRequest(
        applyWatch,
        () => api.outbounds.update(id, input),
        serverId,
      );
      return response.outbound;
    },
    onMutate: async ({ id, input }) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<Outbound[]>(queryKey);

      if (previous) {
        queryClient.setQueryData<Outbound[]>(
          queryKey,
          previous.map((item) =>
            item.id === id ? applyOutboundInput(item, input) : item,
          ),
        );
      }

      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKey, context.previous);
      }
    },
    onSuccess: (outbound) => {
      queryClient.setQueryData<Outbound[]>(queryKey, (current) =>
        current?.map((item) => (item.id === outbound.id ? outbound : item)),
      );
    },
    onSettled: () => invalidateOutboundViews(queryClient, serverId),
  });
}

export function useDeleteOutbound(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) =>
      trackApplyRequest(applyWatch, () => api.outbounds.remove(id), serverId),
    onSuccess: () => invalidateOutboundViews(queryClient, serverId),
  });
}

/**
 * 单台服务器的端口转发规则。
 *
 * 后端可能暂时 404：不重试，由页面展示中文错误态与「重试」。
 * 写操作成功后统一失效列表，让下一次心跳的 `runtime` 覆盖旧状态。
 */
export function useForwards(serverId: string) {
  return useQuery<Forward[]>({
    queryKey: queryKeys.forwards(serverId),
    queryFn: async () => (await api.forwards.list(serverId)).items,
    enabled: Boolean(serverId),
    staleTime: 5_000,
    retry: false,
  });
}

function invalidateForwardViews(
  queryClient: ReturnType<typeof useQueryClient>,
  serverId: string,
) {
  void queryClient.invalidateQueries({
    queryKey: queryKeys.forwards(serverId),
  });
  // 每次写操作都会推高 config_version，服务器列表也要跟着刷新。
  void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
  invalidateStatsOverview(queryClient);
}

function applyForwardInput(forward: Forward, input: UpdateForwardInput): Forward {
  return {
    ...forward,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.listen_port !== undefined
      ? { listen_port: input.listen_port }
      : {}),
    ...(input.target_host !== undefined
      ? { target_host: input.target_host }
      : {}),
    ...(input.target_port !== undefined
      ? { target_port: input.target_port }
      : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.count_traffic !== undefined
      ? { count_traffic: input.count_traffic }
      : {}),
    ...(input.engine !== undefined ? { engine: input.engine } : {}),
    // 协议是权威字段；旧的 udp 位只是镜像（both = true），与后端一致。
    ...(input.protocol !== undefined
      ? { protocol: input.protocol, udp: input.protocol === "both" }
      : {}),
  };
}

export function useCreateForward(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<Forward, Error, CreateForwardInput>({
    mutationFn: async (input) => {
      const response = await trackApplyRequest(
        applyWatch,
        () => api.forwards.create(serverId, input),
        serverId,
      );
      return response.forward;
    },
    onSuccess: () => invalidateForwardViews(queryClient, serverId),
  });
}

export function useUpdateForward(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();
  const queryKey = queryKeys.forwards(serverId);

  return useMutation<
    Forward,
    Error,
    { id: string; input: UpdateForwardInput },
    { previous?: Forward[] }
  >({
    mutationFn: async ({ id, input }) => {
      const response = await trackApplyRequest(
        applyWatch,
        () => api.forwards.update(id, input),
        serverId,
      );
      return response.forward;
    },
    onMutate: async ({ id, input }) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<Forward[]>(queryKey);

      if (previous) {
        queryClient.setQueryData<Forward[]>(
          queryKey,
          previous.map((item) =>
            item.id === id ? applyForwardInput(item, input) : item,
          ),
        );
      }

      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKey, context.previous);
      }
    },
    onSettled: () => {
      // 返回值不带 runtime，合并会丢状态；直接让列表重新拉权威值。
      void invalidateForwardViews(queryClient, serverId);
    },
  });
}

export function useDeleteForward(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) =>
      trackApplyRequest(applyWatch, () => api.forwards.remove(id), serverId),
    onSuccess: () => invalidateForwardViews(queryClient, serverId),
  });
}

/**
 * 线性多跳转发链。列表里的 `listening` / `target_ok` 来自 Agent 心跳，
 * 所以写操作完成后让列表重新拉权威值，而不是本地拼接运行时状态。
 */
export function useChains() {
  return useQuery<Chain[]>({
    queryKey: queryKeys.chains,
    queryFn: async () => (await api.chains.list()).items,
    staleTime: 5_000,
    retry: false,
  });
}

function invalidateChainViews(
  queryClient: ReturnType<typeof useQueryClient>,
) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.chains });
  // 每次写操作都会推高所有涉及服务器的 config_version，服务器列表也要刷新。
  void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
  invalidateStatsOverview(queryClient);
}

/**
 * 只合并配置字段：`degraded` / `groups[].members[].listening` 这类运行时状态
 * 由心跳维护，不能用表单值覆盖。组与成员的增删在 `onSettled` 里由重新拉取兜底。
 */
function applyChainInput(chain: Chain, input: UpdateChainInput): Chain {
  return {
    ...chain,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.target_host !== undefined
      ? { target_host: input.target_host }
      : {}),
    ...(input.target_port !== undefined
      ? { target_port: input.target_port }
      : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.engine !== undefined ? { engine: input.engine } : {}),
    ...(input.transport !== undefined
      ? { transport: input.transport }
      : {}),
    ...(input.protocol !== undefined
      ? { protocol: input.protocol, udp: input.protocol === "both" }
      : {}),
  };
}

export function useCreateChain() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<Chain, Error, CreateChainPayload>({
    mutationFn: async (input) =>
      (await trackApplyRequest(applyWatch, () => api.chains.create(input))).chain,
    onSuccess: () => invalidateChainViews(queryClient),
  });
}

export function useUpdateChain() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();
  const queryKey = queryKeys.chains;

  return useMutation<
    Chain,
    Error,
    { id: string; input: UpdateChainInput },
    { previous?: Chain[] }
  >({
    mutationFn: async ({ id, input }) =>
      (
        await trackApplyRequest(applyWatch, () => api.chains.update(id, input))
      ).chain,
    onMutate: async ({ id, input }) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<Chain[]>(queryKey);

      if (previous) {
        queryClient.setQueryData<Chain[]>(
          queryKey,
          previous.map((item) =>
            item.id === id ? applyChainInput(item, input) : item,
          ),
        );
      }

      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKey, context.previous);
      }
    },
    onSettled: () => {
      // 返回值不含每组成员运行时状态，合并会丢状态；直接让列表重新拉权威值。
      void invalidateChainViews(queryClient);
    },
  });
}

export function useDeleteChain() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) => trackApplyRequest(applyWatch, () => api.chains.remove(id)),
    onSuccess: () => invalidateChainViews(queryClient),
  });
}

/**
 * 管理员链模板：只定义链形态，写操作不影响任何已下发的链，因此不需要
 * 刷新服务器或链列表；但删除模板会级联清掉套餐白名单，要一并失效套餐缓存。
 */
export function useChainTemplates() {
  return useQuery<ChainTemplate[]>({
    queryKey: queryKeys.chainTemplates,
    queryFn: async () => (await api.chainTemplates.list()).items,
    staleTime: 5_000,
    retry: false,
  });
}

function invalidateChainTemplateViews(
  queryClient: ReturnType<typeof useQueryClient>,
) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.chainTemplates });
  void queryClient.invalidateQueries({ queryKey: queryKeys.myChainTemplates });
  void queryClient.invalidateQueries({
    queryKey: queryKeys.chainTemplateInsights,
  });
  void queryClient.invalidateQueries({ queryKey: queryKeys.packages });
  invalidateStatsOverview(queryClient);
}

export function useCreateChainTemplate() {
  const queryClient = useQueryClient();

  return useMutation<ChainTemplate, Error, CreateChainTemplateInput>({
    mutationFn: async (input) =>
      (await api.chainTemplates.create(input)).template,
    onSuccess: () => invalidateChainTemplateViews(queryClient),
  });
}

export function useUpdateChainTemplate() {
  const queryClient = useQueryClient();

  return useMutation<
    ChainTemplate,
    Error,
    { id: string; input: UpdateChainTemplateInput }
  >({
    mutationFn: async ({ id, input }) =>
      (await api.chainTemplates.update(id, input)).template,
    onSuccess: () => invalidateChainTemplateViews(queryClient),
  });
}

export function useDeleteChainTemplate() {
  const queryClient = useQueryClient();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) => api.chainTemplates.remove(id),
    onSuccess: () => invalidateChainTemplateViews(queryClient),
  });
}

/**
 * 一条链的延迟历史。只有展开「延迟趋势」时才请求；时间窗变化会换 key
 * 并重新请求，空数组表示「还没有样本」而不是错误。
 */
export function useChainLatency(
  chainId: string,
  hours: number,
  enabled = true,
  refetchIntervalMs?: number,
) {
  return useQuery<ChainLatencyPoint[]>({
    queryKey: queryKeys.chainLatency(chainId, hours),
    queryFn: async () => (await api.chains.latency(chainId, hours)).points,
    enabled: enabled && Boolean(chainId),
    // 切换时间窗必须重新请求；延迟历史本身是低频数据，不额外缓存旧窗口。
    staleTime: 0,
    retry: false,
    // 链详情弹窗沿用历史行为不轮询；概览链路时延 tab 传入 30s，跟主查询同步。
    refetchInterval: refetchIntervalMs ?? false,
    refetchIntervalInBackground: false,
  });
}

/**
 * 一条链的可用率 / 丢包（探测失败率近似）趋势。
 *
 * 与延迟趋势一致：只有展开面板时才发请求；切窗口换 key 重新拉取。
 */
export function useChainProbe(
  chainId: string,
  hours: number,
  enabled = true,
) {
  return useQuery<ChainProbeResponse>({
    queryKey: queryKeys.chainProbe(chainId, hours),
    queryFn: async () => api.chains.availability(chainId, hours),
    enabled: enabled && Boolean(chainId),
    staleTime: 0,
    retry: false,
  });
}

/** 路由规则列表：统一按 sort_order 排序，后端返回顺序不稳定时也一致。 */
export function useRoutingRules(serverId: string) {
  return useQuery<RoutingRule[]>({
    queryKey: queryKeys.routingRules(serverId),
    queryFn: async () =>
      (await api.routingRules.list(serverId)).items
        .slice()
        .sort(compareRoutingRules),
    enabled: Boolean(serverId),
    staleTime: 5_000,
    retry: false,
  });
}

function applyRoutingRuleInput(
  rule: RoutingRule,
  input: UpdateRoutingRuleInput,
): RoutingRule {
  return {
    ...rule,
    ...(input.sort_order !== undefined
      ? { sort_order: input.sort_order }
      : {}),
    ...(input.inbound_tag !== undefined
      ? { inbound_tag: input.inbound_tag }
      : {}),
    ...(input.domain !== undefined ? { domain: input.domain } : {}),
    ...(input.ip !== undefined ? { ip: input.ip } : {}),
    ...(input.outbound_tag !== undefined
      ? { outbound_tag: input.outbound_tag }
      : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
  };
}

export function useCreateRoutingRule(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<RoutingRule, Error, CreateRoutingRuleInput>({
    mutationFn: async (input) => {
      const response = await trackApplyRequest(
        applyWatch,
        () => api.routingRules.create(serverId, input),
        serverId,
      );
      return response.rule;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.routingRules(serverId),
      });
    },
  });
}

export function useUpdateRoutingRule(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();
  const queryKey = queryKeys.routingRules(serverId);

  return useMutation<
    RoutingRule,
    Error,
    { id: string; input: UpdateRoutingRuleInput },
    { previous?: RoutingRule[] }
  >({
    mutationFn: async ({ id, input }) => {
      const response = await trackApplyRequest(
        applyWatch,
        () => api.routingRules.update(id, input),
        serverId,
      );
      return response.rule;
    },
    onMutate: async ({ id, input }) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<RoutingRule[]>(queryKey);

      if (previous) {
        queryClient.setQueryData<RoutingRule[]>(
          queryKey,
          previous.map((item) =>
            item.id === id ? applyRoutingRuleInput(item, input) : item,
          ),
        );
      }

      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKey, context.previous);
      }
    },
    onSuccess: (rule) => {
      queryClient.setQueryData<RoutingRule[]>(queryKey, (current) =>
        current?.map((item) => (item.id === rule.id ? rule : item)),
      );
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey });
      invalidateStatsOverview(queryClient);
    },
  });
}

export function useDeleteRoutingRule(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) =>
      trackApplyRequest(applyWatch, () => api.routingRules.remove(id), serverId),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.routingRules(serverId),
      });
    },
  });
}

export interface RoutingRuleOrderPatch {
  id: string;
  sort_order: number;
}

/**
 * 调整路由规则顺序。
 *
 * 后端只有 `sort_order` 一个维度，且新建规则可能都拿到默认 0，
 * 所以这里不做「两两交换」，而是按当前表格顺序重新编号成 0..n-1：
 * 只提交编号真正变化的规则，重复的 sort_order 也能被纠正。
 * 后端原子批量接口一次请求改完并只下发 / bump 一次。
 */
export function useReorderRoutingRules(serverId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();
  const queryKey = queryKeys.routingRules(serverId);

  return useMutation<
    void,
    Error,
    { ordered: RoutingRule[]; patches: RoutingRuleOrderPatch[] },
    { previous?: RoutingRule[] }
  >({
    mutationFn: async ({ patches }) => {
      if (patches.length === 0) return;
      await trackApplyRequest(
        applyWatch,
        () => api.routingRules.reorder(serverId, patches),
        serverId,
      );
    },
    onMutate: async ({ ordered }) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<RoutingRule[]>(queryKey);
      queryClient.setQueryData(queryKey, [...ordered].sort(compareRoutingRules));
      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKey, context.previous);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey });
      invalidateStatsOverview(queryClient);
    },
  });
}

/** 证书元数据列表；私钥不会下发到前端。 */
export function useCertificates() {
  return useQuery<Certificate[]>({
    queryKey: queryKeys.certificates,
    queryFn: async () => (await api.certificates.list()).items,
    staleTime: 30_000,
  });
}

/** 证书增删都会影响概览的 `expiring_certs` 告警。 */
function invalidateCertificateViews(
  queryClient: ReturnType<typeof useQueryClient>,
) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.certificates });
  void queryClient.invalidateQueries({ queryKey: queryKeys.statsOverview });
}

export function useCreateCertificate() {
  const queryClient = useQueryClient();

  return useMutation<Certificate, Error, CreateCertificateInput>({
    mutationFn: async (input) =>
      (await api.certificates.create(input)).certificate,
    onSuccess: () => invalidateCertificateViews(queryClient),
  });
}

export function useDeleteCertificate() {
  const queryClient = useQueryClient();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) => api.certificates.remove(id),
    onSuccess: () => invalidateCertificateViews(queryClient),
  });
}

export function useUsers(q: string, options: { enabled?: boolean } = {}) {
  return useQuery<UserView[]>({
    queryKey: queryKeys.users(q),
    // 选择器 / 预览仍要旧契约的「一次 200 条」；用户页改用 useUsersPage。
    queryFn: async () =>
      (await api.users(q, { limit: USERS_LEGACY_FETCH_LIMIT, offset: 0 }))
        .items,
    enabled: options.enabled ?? true,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  });
}

/**
 * 用户列表页：服务端分页，每页 `USERS_PAGE_SIZE`（50）条。
 *
 * 请求带 `limit/offset`；新主控回 `total` 时页码由 total 决定。旧主控忽略
 * `offset` 且没有 `total`，此时按旧上限 200 重取一次，由 `resolveUsersPage`
 * 在客户端切页（降级，不白屏）。删除 / 停用后的刷新由 `["users"]` 前缀失效
 * 命中这里，越界页由页面夹回上一页。
 *
 * 保留 `keepPreviousData` 只为翻页时页脚 / 页码不闪断；页面必须在
 * `isPlaceholderData` 时渲染骨架而不是旧页行，否则新页码下面会挂上一页数据。
 */
export function useUsersPage(q: string, page: number) {
  return useQuery<UsersListResponse<UserView>>({
    queryKey: queryKeys.usersPage(q, page),
    queryFn: async () => {
      const result = await api.users(q, usersPageQuery(page, USERS_PAGE_SIZE));
      if (hasServerUserTotal(result)) return result;
      // 旧后端：offset 被忽略，只回当前 limit 条；重取旧上限的全量。
      return api.users(q, {
        limit: USERS_LEGACY_FETCH_LIMIT,
        offset: 0,
      });
    },
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  });
}

/**
 * P6：订阅列表（管理员），每行带生效规则模板。
 *
 * 后端可能暂时 404：不重试，由订阅页展示中文错误态与「重试」。
 * 用户、套餐或套餐实例变化都会影响「生效模板」的解析结果，相关 mutation 会
 * 统一失效 `["subscriptions"]` 前缀的缓存。
 */
export function useSubscriptions(
  q: string,
  options: { enabled?: boolean } = {},
) {
  return useQuery<Subscription[]>({
    queryKey: queryKeys.subscriptions(q),
    queryFn: async () => (await api.subscriptions(q)).items,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    retry: false,
    enabled: options.enabled ?? true,
  });
}

/**
 * 用户 / 套餐 / 套餐实例的改动都会改变订阅的「生效规则模板」：
 * 用户绑定、套餐绑定、当前套餐实例都可能被解析顺序命中，所以统一失效订阅列表。
 */
function invalidateSubscriptionViews(
  queryClient: ReturnType<typeof useQueryClient>,
) {
  void queryClient.invalidateQueries({ queryKey: ["subscriptions"] });
  invalidateStatsOverview(queryClient);
}

export function useCreateUser() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<UserView, Error, CreateUserInput>({
    mutationFn: async (input) =>
      (await trackApplyRequest(applyWatch, () => api.createUser(input))).user,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["users"] });
      invalidateSubscriptionViews(queryClient);
    },
  });
}

export function useUpdateUser() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<UserView, Error, { id: string; input: UpdateUserInput }>({
    mutationFn: async ({ id, input }) =>
      (await trackApplyRequest(applyWatch, () => api.updateUser(id, input))).user,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["users"] });
      // 规则模板绑定变了，订阅列表里展示的「生效模板」也会变。
      invalidateSubscriptionViews(queryClient);
    },
  });
}

export function useResetAccountUsage() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<UserView, Error, string>({
    mutationFn: async (id) =>
      (await trackApplyRequest(applyWatch, () => api.resetAccountUsage(id))).user,
    onSuccess: (updated, id) => {
      // 套餐抽屉用 `userPackages(id)` 的缓存；只失效 ["users"] 会让已打开的
      // 套餐卡继续显示旧的已用流量，红条 / 重置按钮也停在旧状态。
      // 先用 mutation 返回的权威用户行补丁用户列表缓存，让抽屉里派生的
      // user（红条依赖 quota_exceeded）立即更新，再失效确认。
      queryClient.setQueriesData<UsersListResponse<UserView>>(
        {
          queryKey: ["users"],
          predicate: (query) => {
            const data = query.state.data as
              | { items?: unknown }
              | undefined;
            return Array.isArray(data?.items);
          },
        },
        (current) =>
          replaceUserInList(current, updated) as
            | UsersListResponse<UserView>
            | undefined,
      );
      void queryClient.invalidateQueries({ queryKey: ["users"] });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.userPackages(id),
      });
      invalidateSubscriptionViews(queryClient);
    },
  });
}

export function useDeleteUser() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) => trackApplyRequest(applyWatch, () => api.deleteUser(id)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["users"] });
      invalidateSubscriptionViews(queryClient);
    },
  });
}

export function usePackages() {
  return useQuery<Package[]>({
    queryKey: queryKeys.packages,
    queryFn: async () => (await api.packages()).items,
    staleTime: 10_000,
  });
}

export function useCreatePackage() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<Package, Error, CreatePackageInput>({
    mutationFn: async (input) =>
      (await trackApplyRequest(applyWatch, () => api.createPackage(input))).package,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["packages"] });
      invalidateSubscriptionViews(queryClient);
    },
  });
}

export function useUpdatePackage() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<
    Package,
    Error,
    { id: string; input: UpdatePackageInput }
  >({
    mutationFn: async ({ id, input }) =>
      (await trackApplyRequest(applyWatch, () => api.updatePackage(id, input)))
        .package,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["packages"] });
      void queryClient.invalidateQueries({ queryKey: ["users"] });
      // 套餐名/额度会嵌在用户的套餐视图里，刷新已打开的用户抽屉。
      void queryClient.invalidateQueries({ queryKey: ["user"] });
      // 套餐的默认规则模板变了，订阅列表的生效模板也要重算。
      invalidateSubscriptionViews(queryClient);
    },
  });
}

export function useDeletePackage() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) => trackApplyRequest(applyWatch, () => api.deletePackage(id)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["packages"] });
      invalidateSubscriptionViews(queryClient);
    },
  });
}

/**
 * 商店上架字段（价格 / 排序 / 卖点 / 是否上架）。
 *
 * 与 `useUpdatePackage` 分开：改价不会触发规则模板重算，只需刷新套餐列表
 * 与用户商店快照。
 */
export function useUpdatePackageStore() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<
    Package,
    Error,
    { id: string; input: UpdatePackageStoreInput }
  >({
    mutationFn: async ({ id, input }) =>
      (
        await trackApplyRequest(applyWatch, () =>
          api.updatePackageStore(id, input),
        )
      ).package,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["packages"] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.meStore });
    },
  });
}

/** 管理端订单列表；`status = ""` 表示全部。 */
export function useOrders(
  status: OrderStatusKind | "" = "",
  options: { enabled?: boolean; refetchInterval?: number } = {},
) {
  return useQuery<Order[]>({
    queryKey: queryKeys.orders(status),
    queryFn: async () =>
      (await api.orders(status ? { status } : {})).items,
    enabled: options.enabled ?? true,
    staleTime: 5_000,
    // 侧栏「待确认」角标复用这份缓存：同一 key 下每 60 秒刷新一次，
    // 不额外打接口；其它订单页调用不传 interval，保持原来的按需刷新。
    refetchInterval: options.refetchInterval ?? false,
    refetchIntervalInBackground: false,
  });
}

function invalidateOrderViews(
  queryClient: ReturnType<typeof useQueryClient>,
) {
  void queryClient.invalidateQueries({ queryKey: ["orders"] });
  void queryClient.invalidateQueries({ queryKey: queryKeys.meStore });
  void queryClient.invalidateQueries({ queryKey: queryKeys.meStoreOrders });
  void queryClient.invalidateQueries({ queryKey: queryKeys.meSummary });
  invalidateStatsOverview(queryClient);
}

/** 标记已支付：只记录收款，不开通套餐。 */
export function useMarkOrderPaid() {
  const queryClient = useQueryClient();

  return useMutation<Order, Error, string>({
    mutationFn: async (id) => (await api.markOrderPaid(id)).order,
    onSuccess: () => invalidateOrderViews(queryClient),
  });
}

/**
 * 管理端取消订单：
 * - pending：与会员自助取消共用状态机语义；
 * - paid：必须带 `refund_confirmed: true`（已线下退款或无需退款）与可选
 *   `refund_note`，后端记录 `refunded_at` / `refund_note`；未确认 409。
 */
export function useCancelOrder() {
  const queryClient = useQueryClient();

  return useMutation<Order, Error, CancelOrderInput>({
    mutationFn: async ({ id, refund_confirmed, refund_note }) =>
      (
        await api.cancelOrder(id, {
          ...(refund_confirmed !== undefined ? { refund_confirmed } : {}),
          ...(refund_note !== undefined ? { refund_note } : {}),
        })
      ).order,
    onSuccess: () => invalidateOrderViews(queryClient),
  });
}

/** 开通套餐：立即给用户增加一张套餐实例。 */
export function useFulfillOrder() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<Order, Error, string>({
    mutationFn: async (id) =>
      (await trackApplyRequest(applyWatch, () => api.fulfillOrder(id))).order,
    onSuccess: () => {
      invalidateOrderViews(queryClient);
      // 履约后用户多了一张套餐实例：管理员用户列表 / 用户详情（套餐与流量）
      // 以及用户自己的 me 查询都要重新取，否则会继续显示旧套餐。
      void queryClient.invalidateQueries({ queryKey: ["users"] });
      void queryClient.invalidateQueries({ queryKey: ["user"] });
      void queryClient.invalidateQueries({ queryKey: ["me"] });
      // 开通后用户订阅里的节点范围可能变化。
      invalidateSubscriptionViews(queryClient);
    },
  });
}

/** 生成兑换码（数量 1–100）；返回明文码。 */
export function useCreateRedeemCodes() {
  const queryClient = useQueryClient();

  return useMutation<RedeemCode[], Error, CreateRedeemCodesInput>({
    mutationFn: async (input) => (await api.createRedeemCodes(input)).items,
    onSuccess: (items) => {
      const packageId = items[0]?.package_id;
      // 精确失效该套餐的两个列表：生成后未使用码数量会变。
      if (packageId) {
        void queryClient.invalidateQueries({
          queryKey: ["redeem-codes", packageId],
        });
      } else {
        void queryClient.invalidateQueries({ queryKey: ["redeem-codes"] });
      }
    },
  });
}

/** 作废一个未使用兑换码；成功后失效该套餐的兑换码列表。 */
export function useRevokeRedeemCode() {
  const queryClient = useQueryClient();

  return useMutation<{ ok: true }, Error, { code: string; packageId: string }>({
    mutationFn: (input) => api.revokeRedeemCode(input.code),
    onSuccess: (_result, input) => {
      void queryClient.invalidateQueries({
        queryKey: ["redeem-codes", input.packageId],
      });
    },
  });
}

/** 某套餐的兑换码；`enabled = false` 时不请求（收起状态）。 */
export function useRedeemCodes(packageId: string, unused = true, enabled = true) {
  return useQuery<RedeemCode[]>({
    queryKey: queryKeys.redeemCodes(packageId, unused),
    queryFn: async () => (await api.redeemCodes(packageId, unused)).items,
    enabled: enabled && Boolean(packageId),
    staleTime: 5_000,
  });
}

/**
 * 用户商店快照。
 *
 * 旧后端没有 `/api/v1/me/store`（404）时返回 `null`，页面显示「商店暂未开放」，
 * 而不是把 404 当成网络错误让人反复重试。其它错误照常抛出。
 */
export function useMeStore(
  options: { poll?: boolean; enabled?: boolean } = {},
) {
  return useQuery<MeStoreResponse | null>({
    queryKey: queryKeys.meStore,
    queryFn: async () => {
      try {
        return await api.me.store.list();
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    enabled: options.enabled ?? true,
    staleTime: 5_000,
    // 商店页有 pending / paid 订单时轮询（含 `pending_orders` 自检兜底）。
    refetchInterval: (query) =>
      options.poll || hasPendingStoreOrders(query.state.data?.pending_orders)
        ? ME_STORE_POLL_MS
        : false,
    refetchIntervalInBackground: false,
  });
}

/**
 * 自己的商店订单；旧后端 404 时按空列表处理（页面不显示错误）。
 *
 * 有 pending / paid 订单时每 15 秒刷新，直到管理员开通（fulfilled）或取消；
 * 页签隐藏时不轮询，回到可见且仍有未完成订单时立刻补拉一次。
 */
export function useMeStoreOrders() {
  const query = useQuery<StoreOrder[]>({
    queryKey: queryKeys.meStoreOrders,
    queryFn: async () => {
      try {
        return (await api.me.store.orders()).items;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return [];
        throw error;
      }
    },
    staleTime: 5_000,
    refetchInterval: (query) =>
      memberStoreOrdersRefetchInterval(query.state.data),
    refetchIntervalInBackground: false,
  });
  // 全局 refetchOnWindowFocus=false：后台切回时若仍有未完成订单，立即补拉，
  // 不等下一个 15 秒，避免「刚开通却还看到待支付」。
  useRefetchWhenVisible(query.refetch, hasOpenStoreOrders(query.data));
  return query;
}

/** 提交购买订单（待管理员确认收款）。 */
export function useCreateStoreOrder() {
  const queryClient = useQueryClient();

  return useMutation<StoreOrder, Error, CreateStoreOrderInput>({
    mutationFn: async (input) => (await api.me.store.createOrder(input)).order,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.meStore });
      void queryClient.invalidateQueries({ queryKey: queryKeys.meStoreOrders });
    },
  });
}

/**
 * 取消自己的待支付订单（幂等；重复取消返回当前订单）。
 *
 * 取消后 pending 唯一索引被释放，同套餐可以重新下单；刷新订单列表、
 * 商店快照（pending_orders / 购买 CTA）、当前套餐摘要与管理端订单缓存。
 */
export function useCancelStoreOrder() {
  const queryClient = useQueryClient();

  return useMutation<StoreOrder, Error, string>({
    mutationFn: async (id) => (await api.me.store.cancelOrder(id)).order,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.meStore });
      void queryClient.invalidateQueries({ queryKey: queryKeys.meStoreOrders });
      void queryClient.invalidateQueries({ queryKey: queryKeys.meSummary });
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
    },
  });
}

/**
 * 兑换码兑换；成功后新套餐实例即时生效（可能叠加）。
 *
 * 兑换成功后同样要接 apply 结果：后端写库成功但 Agent 尚未确认时返回
 * 200 + `applied=false` / `apply_pending=true`。接入统一 watcher 后，会员端
 * 只看到中性「已保存，等待服务器生效 / Agent 上线后自动生效」提示，不暴露
 * 管理员侧的失败服务器列表细节（由 ApplyPendingProvider 按角色区分）。
 */
export function useRedeemStoreCode() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<RedeemResult, Error, string>({
    mutationFn: (code) =>
      trackApplyRequest(applyWatch, () => api.me.store.redeem(code)),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.meStore });
      void queryClient.invalidateQueries({ queryKey: queryKeys.meStoreOrders });
      void queryClient.invalidateQueries({ queryKey: queryKeys.meSummary });
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
    },
  });
}

export function useUserPackages(userId: string) {
  return useQuery<UserPackageView[]>({
    queryKey: queryKeys.userPackages(userId),
    queryFn: async () => (await api.userPackages(userId)).items,
    enabled: Boolean(userId),
    staleTime: 5_000,
  });
}

function invalidateUserPackages(
  queryClient: ReturnType<typeof useQueryClient>,
  userId: string,
) {
  void queryClient.invalidateQueries({
    queryKey: queryKeys.userPackages(userId),
  });
  void queryClient.invalidateQueries({ queryKey: ["users"] });
  // 「当前套餐」参与生效规则模板的解析，绑定/解绑后订阅列表要刷新。
  invalidateSubscriptionViews(queryClient);
  invalidateStatsOverview(queryClient);
}

export function useBindUserPackage(userId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<UserPackageView, Error, BindUserPackageInput>({
    mutationFn: async (input) =>
      (
        await trackApplyRequest(applyWatch, () =>
          api.bindUserPackage(userId, input),
        )
      ).item,
    onSuccess: () => invalidateUserPackages(queryClient, userId),
  });
}

/**
 * 创建用户时附带绑定套餐：用户 id 在创建成功后才拿到，不能用固定 userId 的
 * `useBindUserPackage`。成功后与常规绑定走同一套缓存失效。
 */
export function useBindUserPackageForCreate() {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<
    UserPackageView,
    Error,
    { userId: string; input: BindUserPackageInput }
  >({
    mutationFn: async ({ userId, input }) =>
      (
        await trackApplyRequest(applyWatch, () =>
          api.bindUserPackage(userId, input),
        )
      ).item,
    onSuccess: (_item, variables) =>
      invalidateUserPackages(queryClient, variables.userId),
  });
}

export function useUpdateUserPackage(userId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<
    UserPackageView,
    Error,
    { id: string; input: UpdateUserPackageInput }
  >({
    mutationFn: async ({ id, input }) =>
      (
        await trackApplyRequest(applyWatch, () =>
          api.updateUserPackage(id, input),
        )
      ).item,
    onSuccess: () => invalidateUserPackages(queryClient, userId),
  });
}

export function useUnbindUserPackage(userId: string) {
  const queryClient = useQueryClient();
  const applyWatch = useApplyPendingWatcher();

  return useMutation<{ ok: true }, Error, string>({
    mutationFn: (id) => trackApplyRequest(applyWatch, () => api.unbindUserPackage(id)),
    onSuccess: () => invalidateUserPackages(queryClient, userId),
  });
}

export function useLogin() {
  const queryClient = useQueryClient();

  return useMutation<SessionUser, Error, { username: string; password: string }>(
    {
      mutationFn: async ({ username, password }) =>
        (await api.login(username, password)).user,
      onSuccess: (user) => {
        // 同一标签页退出后换账号登录时，QueryClient 里可能还留着上一个会话的
        // 用户 / 服务器 / 订单 / 设置缓存。先整体清空，再写入当前用户。
        queryClient.clear();
        queryClient.setQueryData(queryKeys.me, user);
        void queryClient.invalidateQueries({ queryKey: queryKeys.servers });
        // 通知其它标签页：清缓存并按新会话重新加载，不能继续展示旧账号数据。
        publishAuthSync("login");
      },
    },
  );
}

export function useLogout() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: api.logout,
    onSettled: () => {
      queryClient.clear();
      // 请求失败也清本地缓存并通知其它标签页回登录页（onSettled 语义）。
      publishAuthSync("logout");
    },
  });
}
