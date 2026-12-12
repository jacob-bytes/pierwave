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
import {
  DEFAULT_STATUS_VIEW,
  filterPublicServers,
  loadStatusView,
  matchesGroupFilter,
  matchesServerQuery,
  persistStatusView,
  publicServerCounts,
  publicStatusPhase,
  PUBLIC_STATUS_GRID,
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

function StatusContent({ data }: { data: PublicStatus }) {
  const { t } = useI18n();
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [group, setGroup] = useState<StatusGroupFilter>(null);
  const [query, setQuery] = useState("");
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

  const clear = () => {
    setFilter("all");
    setGroup(null);
    setQuery("");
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
              onFilter={setFilter}
              groups={groupTabs}
              group={group}
              onGroup={setGroup}
              query={query}
              onQuery={setQuery}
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
                <ServerTable servers={filtered} />
              </ErrorBoundary>
            ) : (
              <div
                data-slot="status-server-grid"
                className={PUBLIC_STATUS_GRID}
              >
                {filtered.map((server) => (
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
