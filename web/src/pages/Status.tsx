import { useState, type ComponentProps } from "react";
import {
  CloudOffIcon,
  ListFilterIcon,
  RefreshCwIcon,
  ServerOffIcon,
  ShieldIcon,
} from "lucide-react";
import { EmptyState } from "@/components/common";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ServerCard } from "@/components/status/ServerCard";
import { ServerTable } from "@/components/status/ServerTable";
import {
  PAGE_CONTAINER,
  StatusSkeleton,
} from "@/components/status/StatusSkeleton";
import { Hero } from "@/components/status/Hero";
import { PublicRatesProvider } from "@/components/status/PublicRates";
import { StaleBanner } from "@/components/status/StaleBanner";
import { StatusHeader } from "@/components/status/StatusHeader";
import { Toolbar } from "@/components/status/Toolbar";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useDocumentTitle, useI18n } from "@/i18n";
import type { PublicStatus } from "@/lib/api";
import { isNotFound } from "@/lib/errors";
import { useLoadMoreFocus } from "@/lib/useLoadMoreFocus";
import {
  DEFAULT_STATUS_VIEW,
  filterPublicServers,
  loadStatusView,
  matchesGroupFilter,
  matchesServerQuery,
  nextPublicStatusVisible,
  persistStatusView,
  publicServerCounts,
  publicStatusPhase,
  PUBLIC_STATUS_GRID,
  PUBLIC_STATUS_PAGE_SIZE,
  statusGroupTabs,
  type StatusFilter,
  type StatusGroupFilter,
  type StatusView,
} from "@/lib/publicStatus";
import { usePublicStatus } from "@/lib/queries";
import { formatClockTime } from "@/lib/time";
import { cn } from "@/lib/utils";

/**
 * 探针公开页 `/status`。
 *
 * 版式对照本机 `miniprobe/monitor-theme-default`：页头、一句结论与三个大数字的
 * 总结区、工具栏、卡片网格 / 列表视图，以及卡片内的 24 格可用率条。数据严格按
 * `GET /api/v1/public/status` 的白名单渲染 —— 公开 API 没有的丢包、
 * 运营商、单机流量和历史事件，这里一律不画。
 *
 * 术语：这一页把主机称为「节点」，与管理端 `/servers` 的「服务器」**刻意不同**。
 * 探针页面向访客，他们看到的是「节点是否可用」，而不是一台需要运维的服务器；
 * 「节点」更易懂。同一页面内必须统一，不得混用两种叫法 —— 分组、搜索、空态、
 * 表格与无障碍标签都用「节点」。
 */

/**
 * 空态统一进站内的 `EmptyState`，外面套一张与卡片同材质的底，
 * 让「未接入 / 无匹配 / 未开放 / 暂时不可用」在页面上是同一层视觉。
 *
 * 角色与 `aria-live` 透传给 Card：关闭态是 `role="status"`（礼貌播报），
 * 请求失败是 `role="alert"`（需要立刻告诉访客）。
 */
function StatePanel({ className, ...props }: ComponentProps<typeof Card>) {
  return (
    <Card className={cn("rounded-xl py-0", className)} {...props} />
  );
}

/**
 * 节点列表底部的增量加载条。
 *
 * 公开页不做页码跳转：一是访客只想往下看，二是追加节点不会改变已有卡片的
 * 位置，滚动位置与键盘焦点都能保留。条上始终写明「已加载 x / y 台」，
 * 全部加载完后按钮换成「已全部加载」，不会留下一个点了没反应的控件。
 */
function StatusLoadMore({
  shown,
  total,
  onLoadMore,
}: {
  shown: number;
  total: number;
  onLoadMore: () => void;
}) {
  const { t } = useI18n();
  const remaining = Math.max(0, total - shown);
  // 最后一页按钮会被「已全部加载」替换；把焦点接过去，别掉回 body。
  const allLoadedRef = useLoadMoreFocus<HTMLSpanElement>(remaining > 0);

  return (
    <nav
      data-slot="status-pagination"
      data-shown={shown}
      data-total={total}
      aria-label={t("publicStatus.pagination.aria")}
      className="flex flex-col items-center gap-2 pt-1 sm:flex-row sm:justify-between"
    >
      <span
        data-slot="status-pagination-count"
        className="tnum text-xs text-muted-foreground"
      >
        {t("publicStatus.pagination.loaded", { shown, total })}
      </span>
      {remaining > 0 ? (
        <Button
          data-slot="status-load-more"
          variant="outline"
          size="sm"
          onClick={onLoadMore}
          aria-label={t("publicStatus.pagination.loadMoreAria", {
            remaining,
          })}
        >
          {t("publicStatus.pagination.loadMore", { remaining })}
        </Button>
      ) : (
        <span
          ref={allLoadedRef}
          data-slot="status-all-loaded"
          role="status"
          tabIndex={-1}
          className="rounded text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {t("publicStatus.pagination.allLoaded")}
        </span>
      )}
    </nav>
  );
}

function StatusContent({ data }: { data: PublicStatus }) {
  const { t } = useI18n();
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [group, setGroup] = useState<StatusGroupFilter>(null);
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(PUBLIC_STATUS_PAGE_SIZE);
  const [view, setView] = useState<StatusView>(() =>
    typeof window === "undefined"
      ? DEFAULT_STATUS_VIEW
      : loadStatusView(window.localStorage),
  );

  const changeView = (next: StatusView) => {
    setView(next);
    if (typeof window !== "undefined") {
      persistStatusView(window.localStorage, next);
    }
  };

  /**
   * 筛选 / 搜索 / 分组任一变化都回到第一页。
   *
   * 三个 setter 统一走这里，避免某个入口忘了重置：例如搜索后已经加载到
   * 第 120 台，再点「在线」却仍显示 120 台，看起来像筛选没生效。
   */
  const resetPaging = () => setVisibleCount(PUBLIC_STATUS_PAGE_SIZE);

  const changeFilter = (next: StatusFilter) => {
    setFilter(next);
    resetPaging();
  };

  const changeGroup = (next: StatusGroupFilter) => {
    setGroup(next);
    resetPaging();
  };

  const changeQuery = (next: string) => {
    setQuery(next);
    resetPaging();
  };

  const clear = () => {
    setFilter("all");
    setGroup(null);
    setQuery("");
    resetPaging();
  };

  // 状态标签的计数跟着搜索与分组走，点下去才不会出现「写着 3、点开只剩 0」。
  const searched = data.servers.filter((server) =>
    matchesServerQuery(server, query),
  );
  const counts = publicServerCounts(
    searched.filter((server) => matchesGroupFilter(server, group)),
  );
  // 分组标签从全量节点派生：aria-label 里的计数是「该组节点数」，不随搜索或状态标签缩水，
  // 激活中的分组也不会因为搜索命中 0 而消失。可见数量统一放在「清除筛选 x / y 台」。
  const groupTabs = statusGroupTabs(data.servers);
  const filtered = filterPublicServers(data.servers, filter, query, group);
  // 首屏只挂一页；「加载更多」每次追加一页。切片放在视图分支之前，
  // 卡片与表格天然共用同一份可见集合。
  const visibleServers = filtered.slice(0, visibleCount);
  const narrowing =
    filter !== "all" || query.trim() !== "" || group !== null;

  return (
    <PublicRatesProvider enabled={data.servers.length > 0}>
      {/* Hero 也是一张卡：系列数据形状异常时只替换这一块，下面的节点列表
          与工具栏继续可用。 */}
      <ErrorBoundary variant="card">
        <Hero
          summary={data.summary}
          servers={data.servers}
          series={data.series ?? null}
          generatedAt={data.generated_at}
        />
      </ErrorBoundary>

      <h2 className="sr-only">{t("publicStatus.servers.title")}</h2>
      <div className="mt-4 space-y-4">
        {data.servers.length === 0 ? (
          <StatePanel>
            <EmptyState
              icon={ServerOffIcon}
              title={t("publicStatus.servers.emptyTitle")}
              description={t("publicStatus.servers.emptyDescription")}
            />
          </StatePanel>
        ) : (
          <>
            <Toolbar
              counts={counts}
              total={data.servers.length}
              filter={filter}
              onFilter={changeFilter}
              groups={groupTabs}
              group={group}
              onGroup={changeGroup}
              query={query}
              onQuery={changeQuery}
              view={view}
              onView={changeView}
              narrowing={narrowing}
              shown={filtered.length}
              onClear={clear}
            />

            {filtered.length === 0 ? (
              <StatePanel>
                <EmptyState
                  icon={ListFilterIcon}
                  title={t("publicStatus.servers.emptyFilteredTitle")}
                  description={t(
                    "publicStatus.servers.emptyFilteredDescription",
                  )}
                  action={
                    <Button variant="outline" size="sm" onClick={clear}>
                      {t("publicStatus.toolbar.clearFilters")}
                    </Button>
                  }
                />
              </StatePanel>
            ) : view === "list" ? (
              /* 列表视图整张表作为一个卡片单元兜底：单行抛错时替换表格，
                 不至于把页头、Hero 与工具栏一起白屏。 */
              <ErrorBoundary variant="card">
                <ServerTable servers={visibleServers} />
              </ErrorBoundary>
            ) : (
              <div
                data-slot="status-server-grid"
                className={PUBLIC_STATUS_GRID}
              >
                {visibleServers.map((server) => (
                  /*
                   * 单卡一个边界：某一台机器的数据形状异常时只替换这一张卡，
                   * 页面其它节点、筛选与 Hero 都继续工作。key 用 id，避免轮询
                   * 换数据后把上一台机器的错误状态带到下一台。
                   */
                  <ErrorBoundary key={server.id} variant="card">
                    <ServerCard key={server.id} server={server} />
                  </ErrorBoundary>
                ))}
              </div>
            )}

            {filtered.length > PUBLIC_STATUS_PAGE_SIZE ? (
              <StatusLoadMore
                shown={visibleServers.length}
                total={filtered.length}
                onLoadMore={() =>
                  setVisibleCount((current) =>
                    nextPublicStatusVisible(current, filtered.length),
                  )
                }
              />
            ) : null}
          </>
        )}
      </div>
    </PublicRatesProvider>
  );
}

export default function StatusPage() {
  const { t } = useI18n();
  const status = usePublicStatus();
  const panelName =
    status.data?.panel_name?.trim() || t("publicStatus.headingFallback");
  useDocumentTitle(`${t("publicStatus.pageTitle")} · ${panelName}`);

  const disabled = status.isError && isNotFound(status.error);
  const phase = publicStatusPhase({
    hasData: status.data !== undefined,
    isError: status.isError,
    notFound: disabled,
    serverCount: status.data?.servers.length ?? 0,
  });
  // 轮询瞬时失败：数据还在就继续展示上一份快照，用非阻塞提示条说明
  // 「这次刷新失败」。只有首屏就没拿到数据（phase === "error"）才整页报错。
  // 之前只要 isError 就把 StatusContent 卸载，筛选 / 搜索也跟着丢；现在
  // 组件保持挂载，数据由 React Query 的 last-good data 提供。
  const staleError = status.isError && status.data !== undefined && !disabled;
  const lastSuccessAt =
    status.isError && status.dataUpdatedAt > 0
      ? formatClockTime(status.dataUpdatedAt / 1_000)
      : null;

  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <StatusHeader
        data={status.data}
        isError={status.isError}
        disabled={phase === "disabled"}
      />

      <main className={cn(PAGE_CONTAINER, "flex-1 py-4")}>
        {staleError ? (
          <StaleBanner
            lastSuccessAt={lastSuccessAt}
            retrying={status.isFetching}
            onRetry={() => void status.refetch()}
          />
        ) : null}
        {phase === "loading" ? (
          <StatusSkeleton label={t("publicStatus.loading")} />
        ) : phase === "disabled" ? (
          <StatePanel role="status" aria-live="polite">
            <EmptyState
              icon={ShieldIcon}
              title={t("publicStatus.disabled.title")}
              description={t("publicStatus.disabled.description")}
            />
          </StatePanel>
        ) : phase === "error" ? (
          <StatePanel role="alert" aria-live="assertive">
            <EmptyState
              icon={CloudOffIcon}
              title={t("publicStatus.error.title")}
              description={
                lastSuccessAt
                  ? t("publicStatus.error.lastSuccess", {
                      time: lastSuccessAt,
                    })
                  : t("publicStatus.error.description")
              }
              action={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void status.refetch()}
                  disabled={status.isFetching}
                >
                  <RefreshCwIcon
                    className={cn(
                      "icon-sm",
                      status.isFetching && "animate-spin",
                    )}
                    aria-hidden="true"
                  />
                  {t("publicStatus.error.retry")}
                </Button>
              }
            />
          </StatePanel>
        ) : status.data ? (
          <StatusContent data={status.data} />
        ) : (
          <StatusSkeleton label={t("publicStatus.loading")} />
        )}
      </main>
    </div>
  );
}
