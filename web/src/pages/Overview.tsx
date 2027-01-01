import { useApplyPendingWatcher } from "@/lib/useApplyPendingWatcher";
import { ApplyPendingNotice } from "@/components/servers/ApplyPendingWatcher";
import { useRef, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { LucideIcon } from "lucide-react";
import {
  ActivityIcon,
  ArrowRightIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerIcon,
  TerminalIcon,
  TriangleAlertIcon,
  UsersIcon,
  WaypointsIcon,
} from "lucide-react";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import {
  CopyButton,
  ListError,
  PageHeader,
  SkeletonCard,
} from "@/components/common";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import OverviewInsight from "@/components/overview/OverviewInsight";
import { useOverviewScope } from "@/components/overview/useOverviewScope";
import {
  useOverview,
  useOverviewStats,
  useSettings,
  useTraffic,
} from "@/lib/queries";
import { errorText } from "@/lib/errors";
import { isServiceDown } from "@/lib/serverListFilters";
import { formatBytes } from "@/lib/format";
import {
  agentInstallCommandAvailable,
  agentInstallPreview,
  EXAMPLE_PLACEHOLDER_BASE,
  resolvePublicBase,
} from "@/lib/publicBase";
import {
  formatUpdatedClock,
  forwardChainsKpiLink,
  forwardChainsKpiTone,
  kpiToneIconClass,
  kpiToneTextClass,
  onlineServersKpiLink,
  onlineServersKpiTone,
  todayTrafficKpiLink,
  usersKpiLink,
  type KpiTone,
} from "@/lib/overviewKpiLinks";
import { statsErrorText } from "@/lib/overviewErrors";
import { serverIdsSelectionParam } from "@/lib/overviewScope";
import { OVERVIEW_TRAFFIC_DAYS } from "@/lib/overviewViews";
import { trafficDayOverDay } from "@/lib/trafficDelta";
import { cn } from "@/lib/utils";
import { t, useI18n } from "@/i18n";

/** 把 `936 MB` 拆成大号数字 + 小号单位，主次一眼可分。 */
function ByteValue({ bytes }: { bytes: number }) {
  const text = formatBytes(bytes);
  const split = text.lastIndexOf(" ");
  if (split === -1) return <>{text}</>;
  return (
    <>
      {text.slice(0, split)}
      <span className="ml-1 text-sm font-normal text-muted-foreground">
        {text.slice(split + 1)}
      </span>
    </>
  );
}

function KpiCard({
  to,
  label,
  icon: Icon,
  value,
  settleKey,
  hint,
  delta,
  global,
  tone = "neutral",
}: {
  /** 整卡跳转目标：`?view=...` 留在概览，`/...` 去其它页面。 */
  to: string;
  label: string;
  icon: LucideIcon;
  value: ReactNode;
  /** 数值指纹：只有它变化时才重挂载数字节点，播放 `value-settle`。 */
  settleKey: string;
  hint: ReactNode;
  /** 相对上一周期的变化百分比；没有可比数据时传 null 或省略。 */
  delta?: number | null;
  /** 该 KPI 不受服务器筛选影响（用户 / 套餐实例），加「全局」小字。 */
  global?: boolean;
  /** 异常语义色；0 值时保持中性，只影响图标块与异常数字。 */
  tone?: KpiTone;
}) {
  const hasDelta = typeof delta === "number" && Number.isFinite(delta);
  const deltaText = !hasDelta
    ? null
    : Math.abs(delta) < 0.05
      ? t("overview.trafficDeltaFlat")
      : delta > 0
        ? t("overview.trafficDeltaUp", {
            value: Math.abs(delta).toFixed(1),
          })
        : t("overview.trafficDeltaDown", {
            value: Math.abs(delta).toFixed(1),
          });

  return (
    <Link
      to={to}
      data-kpi-link
      className="group flex h-full min-w-0 flex-col rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <Card
        size="sm"
        data-kpi-card
        data-kpi-tone={tone}
        className="h-full gap-3 transition-[background-color,box-shadow] duration-150 group-hover:ring-primary/40 light:group-hover:shadow-card-hover dark:group-hover:bg-muted/40"
      >
        <CardHeader className="grid-cols-[1fr_auto] items-center gap-2">
          {/* 标签用普通文本而不是 CardDescription：后者会触发卡头的两行网格，
              在只有标签 + 图标时多出一条 8px 空行。 */}
          <p
            data-kpi-label
            className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs leading-tight text-muted-foreground"
          >
            <span className="min-w-0">{label}</span>
            {global ? (
              <span
                data-kpi-global
                className="shrink-0 rounded-sm bg-muted px-1 py-0.5 text-[11px] leading-none text-muted-foreground"
              >
                {t("overview.scope.global")}
              </span>
            ) : null}
          </p>
          <div
            data-kpi-icon
            className={cn(
              "grid size-6 place-items-center rounded-md",
              kpiToneIconClass(tone),
            )}
          >
            <Icon className="icon-sm" />
          </div>
        </CardHeader>
        <CardContent className="flex flex-1 flex-col">
          {/* leading-none 收紧 28px 数字的行距，字号与字重不变。 */}
          <div
            // 只重挂载数字节点，外层 Link / Card 保持不动；数字没变时 key
            // 相同，CSS 动画不会重播。
            key={settleKey}
            data-kpi-value
            className="value-settle flex items-baseline text-[28px] leading-none font-semibold tracking-tight tabular-nums dark:font-medium"
          >
            {value}
          </div>
          {/* 底部对齐：有变化率时不会把同一行的其它卡片撑得高低不一。
              宽屏把变化率并到说明同一行（说明靠左、变化率靠右），
              放不下时才换行，避免四张卡被多出来的一行整体撑高。 */}
          <div className="mt-auto flex flex-col gap-y-0.5 pt-2 sm:flex-row sm:flex-wrap sm:items-baseline sm:justify-between sm:gap-x-3 sm:gap-y-0">
            {deltaText ? (
              // 流量涨跌本身没有好坏：保持 muted，不用绿 / 红，也不加图标。
              <p
                data-kpi-delta
                className="text-xs text-muted-foreground tabular-nums sm:ml-auto sm:whitespace-nowrap"
              >
                {deltaText}
              </p>
            ) : null}
            <p
              data-kpi-hint
              className="text-xs text-muted-foreground sm:order-first sm:whitespace-nowrap"
            >
              {hint}
            </p>
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}

function KpiSkeletons() {
  return (
    <>
      {Array.from({ length: 4 }).map((_, index) => (
        <SkeletonCard key={index} lines={2} />
      ))}
    </>
  );
}

function OverviewSkeleton() {
  return (
    <>
      <section className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <KpiSkeletons />
      </section>
      <section className="grid min-w-0 gap-4">
        <Skeleton className="h-9 w-full rounded-lg" />
        <Card className="gap-4">
          <CardContent className="p-4">
            <Skeleton className="h-[320px] w-full" />
          </CardContent>
        </Card>
      </section>
    </>
  );
}

function OverviewError({
  title,
  message,
  retrying,
  onRetry,
}: {
  title?: string;
  message: string;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <Card>
      <CardContent>
        <ListError
          title={title ?? t("overview.loadFailed")}
          message={message}
          retrying={retrying}
          onRetry={onRetry}
        />
      </CardContent>
    </Card>
  );
}

/**
 * 首次接入的一步。
 *
 * 三张卡共用同一套编号 / 图标 / 标题层级；内容区由调用方填写，
 * 让第 2 步的安装命令可以占满整行而不被固定模板裁掉。
 */
function OnboardingStepCard({
  index,
  icon: Icon,
  title,
  children,
}: {
  index: 1 | 2 | 3;
  icon: LucideIcon;
  title: string;
  children: ReactNode;
}) {
  return (
    <li className="min-w-0">
      <Card
        size="sm"
        data-slot="overview-onboarding-step"
        data-step={index}
        className="h-full gap-0"
      >
        <CardContent className="flex h-full min-w-0 flex-col gap-3 p-4">
          <div className="flex min-w-0 items-center gap-2">
            <span
              data-slot="overview-onboarding-step-number"
              className="grid size-6 shrink-0 place-items-center rounded-full bg-primary/10 text-xs font-medium text-primary tabular-nums"
            >
              {index}
            </span>
            <h3 className="min-w-0 text-[13px] font-medium">{title}</h3>
            <Icon
              aria-hidden="true"
              className="ml-auto icon-sm shrink-0 text-muted-foreground"
            />
          </div>
          {children}
        </CardContent>
      </Card>
    </li>
  );
}

/**
 * 新装系统（0 台服务器 / 列表为空）的三步接入引导。
 *
 * KPI 在这种状态下全是 `—`，没有信息量；这里只回答「下一步做什么」：
 * 添加服务器 → 复制安装命令 → 等待首次心跳。安装地址与后端同源：
 * Agent 对外地址优先，未配置时回退当前访问地址；没有 token 时展示
 * 与后端同构的完整安装命令模板（保留 `<token>` 占位符），并明确说明
 * 创建服务器后才拿到真实值。
 */
function OnboardingGuide() {
  const settings = useSettings();
  const publicBase = resolvePublicBase(
    settings.data?.agent_base_url,
    settings.data?.subscription_base_url,
    "agent",
    typeof window === "undefined"
      ? EXAMPLE_PLACEHOLDER_BASE
      : window.location.origin,
  );
  const installCommand = agentInstallPreview(publicBase);
  const installAvailable = agentInstallCommandAvailable(publicBase);

  return (
    <section
      data-slot="overview-onboarding"
      aria-labelledby="overview-onboarding-title"
      className="space-y-3"
    >
      <h2 id="overview-onboarding-title" className="text-sm font-medium">
        {t("overview.onboarding.title")}
      </h2>
      <div
        data-slot="overview-onboarding-prereqs"
        className="rounded-lg bg-muted/40 px-3 py-2.5 text-xs"
      >
        <p className="font-medium">
          {t("overview.onboarding.prereqs.title")}
        </p>
        <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 leading-relaxed text-muted-foreground">
          <li data-slot="overview-onboarding-prereq">
            {t("overview.onboarding.prereqs.https")}
          </li>
          <li data-slot="overview-onboarding-prereq">
            {t("overview.onboarding.prereqs.xray")}
          </li>
          <li data-slot="overview-onboarding-prereq">
            {t("overview.onboarding.prereqs.agentPackage")}
          </li>
        </ul>
      </div>
      <ol className="grid min-w-0 gap-3 md:grid-cols-3">
        <OnboardingStepCard
          index={1}
          icon={PlusIcon}
          title={t("overview.onboarding.add.title")}
        >
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            {t("overview.onboarding.add.desc")}
          </p>
          <Button asChild size="sm" className="mt-auto self-start">
            <Link to="/servers" data-slot="overview-onboarding-add-link">
              <PlusIcon className="icon-sm" aria-hidden="true" />
              {t("overview.onboarding.add.action")}
            </Link>
          </Button>
        </OnboardingStepCard>

        <OnboardingStepCard
          index={2}
          icon={TerminalIcon}
          title={t("overview.onboarding.install.title")}
        >
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            {t("overview.onboarding.install.desc")}
          </p>
          {installAvailable ? (
            <div
              data-slot="overview-onboarding-install"
              className="flex min-w-0 items-start gap-2 rounded-md border border-border bg-muted/40 p-2"
            >
              <code
                data-slot="overview-onboarding-install-url"
                className="min-w-0 flex-1 break-words font-mono text-xs leading-relaxed text-muted-foreground"
                title={installCommand}
              >
                {installCommand}
              </code>
              <CopyButton
                value={installCommand}
                label={t("overview.onboarding.install.copyLabel")}
                className="shrink-0"
              />
            </div>
          ) : (
            <div
              data-slot="overview-onboarding-install-unavailable"
              role="status"
              className="flex min-w-0 items-start gap-2 rounded-md border border-warning/30 bg-warning/10 p-2 text-xs leading-relaxed text-warning"
            >
              <TriangleAlertIcon
                className="mt-0.5 icon-sm shrink-0"
                aria-hidden="true"
              />
              <p className="min-w-0 break-words">
                {t("overview.onboarding.install.unavailable", {
                  base: publicBase,
                })}
              </p>
            </div>
          )}
          <p
            data-slot="overview-onboarding-token-note"
            className="text-xs leading-relaxed text-muted-foreground"
          >
            {t("overview.onboarding.install.tokenNote")}
          </p>
        </OnboardingStepCard>

        <OnboardingStepCard
          index={3}
          icon={ActivityIcon}
          title={t("overview.onboarding.online.title")}
        >
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            {t("overview.onboarding.online.desc")}
          </p>
          <Button
            asChild
            variant="outline"
            size="sm"
            className="mt-auto self-start"
          >
            <Link to="/servers" data-slot="overview-onboarding-servers-link">
              {t("overview.onboarding.online.action")}
              <ArrowRightIcon className="icon-sm" aria-hidden="true" />
            </Link>
          </Button>
        </OnboardingStepCard>
      </ol>
    </section>
  );
}

export default function OverviewPage() {
  const { locale } = useI18n();
  const applyWatch = useApplyPendingWatcher();
  // 全局 KPI 需要 stats、今日流量的日环比，以及聚合接口里的转发链计数；
  // 趋势 / 分布 / 排行等仍只在「流量」tab 里按需挂载，切到其它 tab 不请求。
  const statsQuery = useOverviewStats();
  const traffic = useTraffic(OVERVIEW_TRAFFIC_DAYS);
  const scope = useOverviewScope();
  // 顶部「转发链」卡只消费聚合接口的 `chains`（全局口径，不受筛选影响）。
  // 与按范围统计的 `scopedOverview` 分开缓存：切换筛选时这张卡不会先变空。
  const chainsOverview = useOverview(OVERVIEW_TRAFFIC_DAYS);
  // 只有缩小了范围才请求带 server_ids 的聚合；全选时沿用 stats 的全量值。
  const scopedOverview = useOverview(
    OVERVIEW_TRAFFIC_DAYS,
    scope.filtered ? scope.selectedIds : [],
    scope.filtered && scope.selectedIds.length > 0,
  );
  const queryClient = useQueryClient();
  const activeOverviewFetching =
    useIsFetching({ queryKey: ["overview"] }) > 0;
  const activeChainsFetching = useIsFetching({ queryKey: ["chains"] }) > 0;
  const activeServersFetching = useIsFetching({ queryKey: ["servers"] }) > 0;
  const activeSettingsFetching =
    useIsFetching({ queryKey: ["settings"] }) > 0;
  const refreshing =
    statsQuery.isFetching ||
    traffic.isFetching ||
    activeOverviewFetching ||
    activeChainsFetching ||
    activeServersFetching ||
    activeSettingsFetching;

  // 页头「更新于 HH:MM」取本页 KPI 相关查询里最近一次成功刷新的时间。
  // React Query 每次成功 refetch（含后台轮询）都会推进 `dataUpdatedAt`，
  // 因此时间跟着数据走，不需要额外的定时器。
  const lastUpdatedAt = Math.max(
    statsQuery.dataUpdatedAt,
    traffic.dataUpdatedAt,
    chainsOverview.dataUpdatedAt,
    scopedOverview.dataUpdatedAt,
  );
  const updatedLabel = t("overview.updatedAt", {
    time: formatUpdatedClock(lastUpdatedAt, locale),
  });

  // 按钮请求中不 disabled（焦点会掉到 body），改用 ref 防同一时刻重复刷新。
  const refreshInFlight = useRef(false);
  function refreshAll() {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    void Promise.allSettled([
      statsQuery.refetch(),
      traffic.refetch(),
      // 只刷新当前 active 的 tab 查询，避免离开的 tab 被无关重拉。
      queryClient.refetchQueries({ queryKey: ["overview"], type: "active" }),
      queryClient.refetchQueries({ queryKey: ["chains"], type: "active" }),
      queryClient.refetchQueries({ queryKey: ["servers"], type: "active" }),
      queryClient.refetchQueries({ queryKey: ["settings"], type: "active" }),
    ]).finally(() => {
      refreshInFlight.current = false;
    });
  }

  const stats = statsQuery.data;
  const trafficDelta = trafficDayOverDay(traffic.data?.days);
  // 当前概览是否缩窄了服务器范围：KPI 跳转要带上同一个 `servers` 参数，
  // 不能从筛选过的数字点进去却看到全站列表。
  const scopeParam = serverIdsSelectionParam(
    scope.servers,
    scope.selectedIds,
  );
  const scopeReady = scope.ready && scope.servers.length > 0;
  const emptyScope = scopeReady && scope.selectedIds.length === 0;
  const scopedOnline = scopeReady
    ? scope.selectedServers.filter((server) => server.status === "online")
        .length
    : (stats?.servers.online ?? 0);
  const scopedTotal = scopeReady
    ? scope.selectedServers.length
    : (stats?.servers.total ?? 0);
  const scopedOffline = Math.max(0, scopedTotal - scopedOnline);
  // 与服务器列表同一口径：Agent 在线但 Xray 没跑属于「服务异常」，不能
  // 在总览里显示成「全部在线」。总览异常服务器数来自后端 summary，已包含它。
  const scopedServiceDown = scopeReady
    ? scope.selectedServers.filter(isServiceDown).length
    : 0;

  // 后端真正应用了筛选才用聚合里的流量；旧主控返回不带 scope，保留全量值。
  const scopedAggregate =
    scope.filtered && scope.selectedIds.length > 0
      ? scopedOverview.data
      : undefined;
  const trafficScoped = scopedAggregate?.scope?.filtered === true;
  // 后端会忽略请求里不认识的 id；这里提示一次，避免用户以为筛选坏了。
  const unknownServerIds = scopedAggregate?.warnings?.unknown_ids ?? [];
  const scopeUnsupported =
    scope.filtered &&
    scope.selectedIds.length > 0 &&
    scopedOverview.isSuccess &&
    !trafficScoped;
  const todayBytes =
    trafficScoped && scopedAggregate
      ? scopedAggregate.kpi.traffic_today
      : stats?.traffic.today_bytes;
  const monthBytes =
    trafficScoped && scopedAggregate
      ? scopedAggregate.kpi.traffic_month
      : stats?.traffic.month_bytes;
  const chains = chainsOverview.data?.chains;
  // 旧主控可能还没有 `chains`；跳转 / 语义色按 0 处理，卡内仍显示「—」。
  const chainBlocked = chains?.blocked ?? 0;
  const chainDegraded = chains?.degraded ?? 0;
  const trafficHint = emptyScope
    ? t("overview.scope.emptyTitle")
    : scope.filtered
      ? scopeUnsupported
        ? t("overview.scope.trafficNeedsUpgrade")
        : scopedOverview.isError
          ? t("overview.scope.trafficUnavailable")
          : t("overview.monthTrafficHint", {
              value: formatBytes(monthBytes ?? 0),
            })
      : t("overview.monthTrafficHint", {
          value: formatBytes(monthBytes ?? 0),
        });
  // 新装系统最先要做的动作是加服务器：主控统计为 0，或服务器列表为空
  // （例如统计与列表短暂不一致）都走同一套接入引导，不显示全 `—` 的 KPI。
  const isNewInstall =
    stats !== undefined &&
    (stats.servers.total === 0 || scope.servers.length === 0);

  return (
    <div className="animate-enter space-y-6">
      <ApplyPendingNotice watcher={applyWatch} />
      <PageHeader
        title={t("overview.title")}
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={refreshAll}
            aria-busy={refreshing}
          >
            <RefreshCwIcon
              className={cn("icon-md", refreshing && "animate-spin")}
            />
            <span>{updatedLabel}</span>
          </Button>
        }
      />

      {statsQuery.isPending ? (
        <OverviewSkeleton />
      ) : statsQuery.isError ? (
        <OverviewError
          message={statsErrorText(statsQuery.error)}
          retrying={statsQuery.isFetching}
          onRetry={() => void statsQuery.refetch()}
        />
      ) : scope.isError ? (
        // 服务器列表失败时不能显示「未选择 / 没有服务器」：那是假空态。
        <OverviewError
          title={t("servers.loadFailed")}
          message={errorText(scope.error, t("servers.loadFailed"))}
          retrying={scope.isFetching}
          onRetry={() => void scope.refetch()}
        />
      ) : !scope.ready ? (
        // 筛选范围还没算出来时先显示骨架，四个 tab 不渲染空态。
        <OverviewSkeleton />
      ) : isNewInstall ? (
        <OnboardingGuide />
      ) : stats ? (
        <>
          {unknownServerIds.length > 0 ? (
            <div
              data-overview-unknown-ids
              className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-xs leading-normal text-warning"
            >
              <TriangleAlertIcon
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
              />
              <span>
                {t("overview.scope.unknownIds", {
                  n: unknownServerIds.length,
                })}
              </span>
            </div>
          ) : null}
          <section
            className="grid grid-cols-2 gap-4 xl:grid-cols-4"
            data-overview-kpis
          >
            <KpiCard
              to={onlineServersKpiLink(scopedOffline, scopeParam)}
              tone={onlineServersKpiTone(scopedOffline)}
              label={t("overview.onlineServers")}
              icon={ServerIcon}
              settleKey={`${scopedOnline}/${scopedTotal}`}
              value={
                emptyScope ? (
                  "—"
                ) : (
                  <>
                    {scopedOnline}
                    <span className="ml-1 text-sm font-normal text-muted-foreground">
                      / {scopedTotal}
                    </span>
                  </>
                )
              }
              hint={
                emptyScope ? (
                  t("overview.scope.emptyTitle")
                ) : scopedOffline > 0 ? (
                  <>
                    <span className={kpiToneTextClass("destructive")}>
                      {scopedOffline}
                    </span>{" "}
                    {t("overview.offlineUnit")}
                  </>
                ) : scopedServiceDown > 0 ? (
                  <span className={kpiToneTextClass("destructive")}>
                    {t("servers.serviceAbnormal", { n: scopedServiceDown })}
                  </span>
                ) : (
                  t("overview.allOnline")
                )
              }
            />
            <KpiCard
              to={usersKpiLink()}
              label={t("overview.usersAndPackages")}
              icon={UsersIcon}
              settleKey={`${stats.users.total}/${stats.packages.instances}`}
              value={
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-1">
                  <span data-kpi-users-total>{stats.users.total}</span>{" "}
                  <span className="text-xs font-normal text-muted-foreground">
                    {t("overview.usersUnit")}
                  </span>{" "}
                  <span
                    aria-hidden="true"
                    className="mx-0.5 text-sm font-normal text-muted-foreground"
                  >
                    /
                  </span>{" "}
                  <span data-kpi-package-instances>
                    {stats.packages.instances}
                  </span>{" "}
                  <span className="text-xs font-normal text-muted-foreground">
                    {t("overview.instancesUnit")}
                  </span>
                </span>
              }
              hint={
                stats.packages.total === 1
                  ? t("overview.usersAndPackagesHintOne", {
                      packages: stats.packages.total,
                    })
                  : t("overview.usersAndPackagesHint", {
                      packages: stats.packages.total,
                    })
              }
              global
            />
            <KpiCard
              to={forwardChainsKpiLink(chainBlocked, chainDegraded, scopeParam)}
              tone={forwardChainsKpiTone(chainBlocked, chainDegraded)}
              label={t("overview.forwardChains")}
              icon={WaypointsIcon}
              settleKey={`${chains?.total ?? "—"}`}
              value={
                <span data-kpi-chains-total>{chains?.total ?? "—"}</span>
              }
              hint={
                <>
                  <span>{t("overview.chainBlocked")} </span>
                  <span
                    className={kpiToneTextClass(
                      chainBlocked > 0 ? "destructive" : "neutral",
                    )}
                  >
                    {chains ? chainBlocked : "—"}
                  </span>
                  <span aria-hidden="true"> · </span>
                  <span>{t("overview.chainDegraded")} </span>
                  <span
                    className={kpiToneTextClass(
                      chainDegraded > 0 ? "warning" : "neutral",
                    )}
                  >
                    {chains ? chainDegraded : "—"}
                  </span>
                </>
              }
              global
            />
            <KpiCard
              to={todayTrafficKpiLink(scopeParam)}
              label={t("overview.todayTraffic")}
              icon={ActivityIcon}
              settleKey={`${todayBytes ?? "—"}`}
              value={
                emptyScope ? "—" : <ByteValue bytes={todayBytes ?? 0} />
              }
              delta={scope.filtered || emptyScope ? null : trafficDelta}
              hint={trafficHint}
            />
          </section>

          {/* 全局 KPI 在 tab 之上；tab 内部只渲染当前视图自己的卡片。 */}
          <section className="grid min-w-0 gap-4" data-overview-insight-section>
            <OverviewInsight stats={stats} scope={scope} />
          </section>
        </>
      ) : null}
    </div>
  );
}
