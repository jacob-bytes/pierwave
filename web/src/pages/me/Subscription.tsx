import { useApplyPendingWatcher } from "@/lib/useApplyPendingWatcher";
import { ApplyPendingNotice } from "@/components/servers/ApplyPendingWatcher";
import { useRef, useState } from "react";
import { toast } from "sonner";
import {
  CopyIcon,
  ExternalLinkIcon,
  InfoIcon,
  Link2Icon,
  Loader2Icon,
  QrCodeIcon,
  RotateCcwIcon,
  SearchIcon,
  SearchXIcon,
  ServerIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useMeShellSummary } from "@/lib/meShell";
import { useLoadMoreFocus } from "@/lib/useLoadMoreFocus";
import { EmptyState } from "@/components/common";
import { SubscriptionQrDialog } from "@/components/subscriptions/SubscriptionQrDialog";
import { ResetSubscriptionDialog } from "@/components/me/ResetSubscriptionDialog";
import { ContactAdminText } from "@/components/me/ContactAdminLink";
import {
  NodeStatusRow,
  NodeStatusSummary,
} from "@/components/me/MeNodeStatus";
import type { MeSummary } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import {
  absoluteSubscriptionUrl,
  subscriptionContentUpdatedAt,
  subscriptionLinkUpdatedAt,
} from "@/lib/meSubscription";
import { nodeStatusById } from "@/lib/meNodeInsights";
import { nodeTargetEndpoint } from "@/lib/meNodeTarget";
import {
  DEFAULT_ME_NODE_FILTER,
  ME_NODE_SORTS,
  clearMeNodeFilters,
  filterMeNodes,
  hasMeNodeFilters,
  nodeProtocolFacets,
  type MeNodeFilterState,
  type MeNodeSort,
} from "@/lib/meNodeFilter";
import { useFocusReturn } from "@/lib/focusReturn";
import {
  ME_NODES_PAGE_SIZE,
  isFirstMeNodesPage,
  meNodeCountDescriptor,
  meNodeFilterIsPartial,
  nodesLoadAllPageBudget,
} from "@/lib/meNodes";
import {
  subscriptionAvailability,
  type SubscriptionAvailabilityReason,
} from "@/lib/subscriptionAvailability";
import { useMeNodeStatus, useMeSummaryNodes } from "@/lib/queries";
import {
  SUBSCRIPTION_CLIENTS,
  buildSubscriptionDeepLink,
  subscriptionDeepLinkKind,
} from "@/lib/subscriptionClients";
import {
  DEFAULT_SUBSCRIPTION_FORMAT,
  SUBSCRIPTION_FORMAT_DESCRIPTIONS,
  SUBSCRIPTION_FORMATS,
  withSubscriptionFormat,
  type SubscriptionFormat,
} from "@/lib/subscriptionFormats";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/time";
import { useI18n, t } from "@/i18n";

/**
 * 无有效订阅时的状态化空态文案。
 *
 * 无套餐 / 过期 / 用尽 / 停用 / 套餐内无可用节点分别说明原因与恢复方式，
 * 不能继续展示可复制 / 可扫码的「死链接」，也不能把空订阅误说成可用。
 */
const SUBSCRIPTION_UNAVAILABLE_COPY: Record<
  Exclude<SubscriptionAvailabilityReason, "active">,
  { title: string; description: string }
> = {
  none: {
    title: "me.subscription.unavailable.none.title",
    description: "me.subscription.unavailable.none.desc",
  },
  expired: {
    title: "me.subscription.unavailable.expired.title",
    description: "me.subscription.unavailable.expired.desc",
  },
  exhausted: {
    title: "me.subscription.unavailable.exhausted.title",
    description: "me.subscription.unavailable.exhausted.desc",
  },
  disabled: {
    title: "me.subscription.unavailable.disabled.title",
    description: "me.subscription.unavailable.disabled.desc",
  },
  "no-nodes": {
    title: "me.subscription.unavailable.noNodes.title",
    description: "me.subscription.unavailable.noNodes.desc",
  },
};

/** 一款客户端一张 chip；点击只切换订阅格式，不额外发请求。 */
function ClientChip({
  id,
  active,
  onClick,
}: {
  id: (typeof SUBSCRIPTION_CLIENTS)[number]["id"];
  active: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      aria-pressed={active}
      data-slot="me-subscription-client"
      data-client={id}
      className={cn(
        "rounded-full font-normal",
        active
          ? "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
          : "text-muted-foreground",
      )}
      onClick={onClick}
    >
      {t(`me.subscription.clients.${id}`)}
    </Button>
  );
}

function SubscriptionCard({
  summary,
  onReset,
}: {
  summary: MeSummary;
  onReset: (trigger: HTMLButtonElement) => void;
}) {
  useI18n();
  const qrFocus = useFocusReturn<HTMLButtonElement>();
  const [format, setFormat] = useState<SubscriptionFormat>(
    DEFAULT_SUBSCRIPTION_FORMAT,
  );
  const [qrOpen, setQrOpen] = useState(false);
  // 无有效套餐 / 节点为空时不渲染链接、复制、二维码、导入与重置：/sub 仍会
  // 返回 200 空 proxies，展示一个可复制的空订阅只会误导用户。
  const availability = subscriptionAvailability(summary);
  if (availability !== "active") {
    const copy = SUBSCRIPTION_UNAVAILABLE_COPY[availability];
    return (
      <Card data-slot="me-subscription-card" className="gap-4">
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <CardTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
            <Link2Icon
              className="size-4 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <span className="truncate">{t("me.subscription.title")}</span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div
            data-slot="me-subscription-unavailable"
            data-reason={availability}
          >
            <EmptyState
              icon={Link2Icon}
              title={t(copy.title)}
              description={
                <ContactAdminText text={t(copy.description)} />
              }
            />
          </div>
        </CardContent>
      </Card>
    );
  }
  const baseUrl = absoluteSubscriptionUrl(summary);
  const url = withSubscriptionFormat(baseUrl, format);
  const deepLinkKind = subscriptionDeepLinkKind(format);
  const deepLink = deepLinkKind
    ? buildSubscriptionDeepLink(url, format)
    : null;
  const contentUpdatedAt = subscriptionContentUpdatedAt(summary);
  const linkUpdatedAt = subscriptionLinkUpdatedAt(summary);
  const updatedAt = contentUpdatedAt ?? linkUpdatedAt;

  async function handleCopy() {
    if (await copyText(url)) {
      toast.success(t("me.subscription.copied"));
    } else {
      toast.error(t("me.subscription.copyError"));
    }
  }

  return (
    <Card data-slot="me-subscription-card" className="gap-4">
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <Link2Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">{t("me.subscription.title")}</span>
        </CardTitle>
        {updatedAt !== null ? (
          <p
            data-slot="me-subscription-updated"
            data-source={contentUpdatedAt !== null ? "content" : "link"}
            className="shrink-0 text-xs text-muted-foreground"
            title={formatAbsoluteTime(updatedAt)}
          >
            {t(
              contentUpdatedAt !== null
                ? "me.subscription.updatedAt"
                : "me.subscription.linkUpdatedAt",
              { time: formatRelativeTime(updatedAt) },
            )}
          </p>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
          <code
            data-slot="me-subscription-address"
            className="order-1 min-w-0 flex-1 truncate whitespace-nowrap rounded-md bg-muted px-2.5 py-2 font-mono text-xs text-muted-foreground sm:order-2"
            title={url}
          >
            {url}
          </code>
          <div className="order-2 flex items-center gap-2 sm:contents">
            <div className="flex min-w-0 items-center gap-2 sm:order-1">
              <span className="hidden text-xs text-muted-foreground sm:inline">
                {t("me.subscription.format")}
              </span>
              <Select
                value={format}
                onValueChange={(value) => setFormat(value as SubscriptionFormat)}
              >
                <SelectTrigger
                  size="sm"
                  data-slot="me-subscription-format"
                  className="h-10! w-[132px] text-xs sm:w-[150px]"
                  aria-label={t("me.subscription.formatAria")}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="start">
                  {SUBSCRIPTION_FORMATS.map((item) => {
                    const description = SUBSCRIPTION_FORMAT_DESCRIPTIONS[item];
                    return (
                      <SelectItem
                        key={item}
                        value={item}
                        className="text-xs"
                        title={description ? t(description) : undefined}
                      >
                        {t(`subscriptions.formats.${item}`)}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>
            <div className="ms-auto flex shrink-0 items-center gap-2 sm:order-3 sm:ms-0">
              <Button
                data-slot="me-subscription-copy"
                size="sm"
                onClick={() => void handleCopy()}
              >
                <CopyIcon className="size-3.5" aria-hidden="true" />
                {t("me.subscription.copy")}
              </Button>
              <Button
                data-slot="me-subscription-qr"
                variant="outline"
                size="sm"
                onClick={(event) => {
                  qrFocus.rememberFromEvent(event);
                  setQrOpen(true);
                }}
              >
                <QrCodeIcon className="size-3.5" aria-hidden="true" />
                {t("me.subscription.qr")}
              </Button>
            </div>
          </div>
        </div>

        {format === "singbox" ? (
          <p
            data-slot="me-subscription-singbox-legacy"
            role="note"
            className="rounded-md border border-warning/25 bg-warning/10 px-2.5 py-2 text-xs leading-relaxed text-warning"
          >
            {t("subscriptions.formatDescriptions.singboxLegacyNotice")}
          </p>
        ) : null}

        <div data-slot="me-subscription-import" className="space-y-2">
          <div
            data-slot="me-subscription-clients"
            role="group"
            aria-labelledby="me-subscription-clients-label"
            className="flex flex-wrap items-center gap-1.5"
          >
            <span
              id="me-subscription-clients-label"
              className="me-1 shrink-0 text-xs text-muted-foreground"
            >
              {t("me.subscription.clientsLabel")}
            </span>
            {SUBSCRIPTION_CLIENTS.map((client) => (
              <ClientChip
                key={client.id}
                id={client.id}
                active={format === client.format}
                onClick={() => setFormat(client.format)}
              />
            ))}
          </div>
          {deepLink && deepLinkKind ? (
            <div
              data-slot="me-subscription-open"
              className="flex flex-wrap items-center gap-x-2 gap-y-1"
            >
              <Button asChild variant="outline" size="sm">
                <a
                  href={deepLink}
                  data-slot="me-subscription-deeplink"
                  data-deep-link-kind={deepLinkKind}
                >
                  <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
                  {t(`me.subscription.openIn.${deepLinkKind}`)}
                </a>
              </Button>
              <span className="text-xs text-muted-foreground">
                {t("me.subscription.installFirst")}
              </span>
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
            <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <ContactAdminText text={t("me.subscription.hint")} />
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={(event) => onReset(event.currentTarget)}
          >
            <RotateCcwIcon className="size-3.5" aria-hidden="true" />
            {t("me.subscription.reset")}
          </Button>
        </div>
      </CardContent>

      {qrOpen ? (
        <SubscriptionQrDialog
          open={qrOpen}
          onOpenChange={(next) => {
            setQrOpen(next);
            if (!next) qrFocus.restore();
          }}
          username={summary.user.username}
          url={url}
          format={format}
        />
      ) : null}
    </Card>
  );
}

function ProtocolChip({
  label,
  value,
  count,
  active,
  onSelect,
}: {
  label: string;
  value: string | null;
  count: number;
  active: boolean;
  onSelect: (value: string | null) => void;
}) {
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      aria-pressed={active}
      data-slot="me-nodes-protocol"
      data-protocol={value ?? "all"}
      className={cn(
        "gap-1 rounded-full px-2 font-normal",
        active
          ? "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
          : "text-muted-foreground",
      )}
      onClick={() => onSelect(value)}
    >
      {label}
      {" "}
      <span className="tabular-nums">{count}</span>
    </Button>
  );
}

function NodesCard({ summary }: { summary: MeSummary }) {
  useI18n();
  const [filter, setFilter] = useState<MeNodeFilterState>(
    DEFAULT_ME_NODE_FILTER,
  );
  // 三种「0 节点」的前提不同，文案必须跟着变：
  // - 断流/过期/停用：恢复后才有；
  // - 没有套餐：开通后才有；
  // - 套餐 active 但节点为 0：套餐范围本身没有可用节点，要找管理员检查。
  const unavailable = ["exhausted", "expired", "disabled"].includes(
    summary.usage.status,
  );
  const noPackage = summary.usage.status === "none";
  // 新后端把「范围内但无法生成配置」的节点单独计数；旧后端缺字段按 0 处理。
  const unavailableCount =
    typeof summary.nodes_unavailable === "number" &&
    Number.isFinite(summary.nodes_unavailable) &&
    summary.nodes_unavailable > 0
      ? Math.floor(summary.nodes_unavailable)
      : 0;

  /*
   * 节点分页：MeShell 在订阅页只请求第一页（100 个），这里把后续页按
   * `nodes_next_offset` 追加。旧后端会忽略 nodes_limit 并回显 0，此时
   * 查询关闭，页面继续使用完整数组（与分页前的行为一致）。
   */
  const paginated = isFirstMeNodesPage(summary);
  const nodesQuery = useMeSummaryNodes(summary);
  const nodePages = nodesQuery.data?.pages;
  const nodes = nodePages
    ? nodePages.flatMap((page) => page.nodes)
    : summary.nodes;
  const totalNodes = paginated
    ? (nodePages?.[0]?.nodes_total ?? summary.nodes_total ?? nodes.length)
    : nodes.length;
  const nodesTotal =
    typeof totalNodes === "number" &&
    Number.isFinite(totalNodes) &&
    totalNodes >= nodes.length
      ? Math.floor(totalNodes)
      : nodes.length;
  const hasNextNodesPage = paginated && nodesQuery.hasNextPage === true;
  const nodesPaged = paginated && nodesTotal > ME_NODES_PAGE_SIZE;
  // 加载到最后一页时按钮消失；焦点移到「已全部加载」，不让键盘用户丢失位置。
  const allNodesLoadedRef = useLoadMoreFocus<HTMLSpanElement>(hasNextNodesPage);

  const facets = nodeProtocolFacets(nodes);
  const filteredNodes = filterMeNodes(nodes, filter);
  const filtering = hasMeNodeFilters(filter);
  // 搜索 / 协议筛选只作用于已加载的页；还有未加载节点时必须说清范围，
  // 不能把「已加载页里没找到」说成「没有匹配节点」。
  const filterPartial = meNodeFilterIsPartial({
    filtering,
    loaded: nodes.length,
    total: nodesTotal,
  });
  const countDescriptor = meNodeCountDescriptor({
    filtering,
    shown: filteredNodes.length,
    loaded: nodes.length,
    total: nodesTotal,
  });

  const [loadingAllNodes, setLoadingAllNodes] = useState(false);
  const loadingAllRef = useRef(false);
  /**
   * 显式「加载全部」：按剩余页数循环拉取，并受 `nodesLoadAllPageBudget`
   * 的页数上限保护；中途失败立即停止，保留已加载的页与错误提示。
   */
  async function loadAllNodes() {
    if (loadingAllRef.current || nodesQuery.isFetchingNextPage) return;
    loadingAllRef.current = true;
    setLoadingAllNodes(true);
    try {
      const budget = nodesLoadAllPageBudget(nodes.length, nodesTotal);
      let result = nodesQuery;
      for (let fetched = 0; fetched < budget; fetched += 1) {
        if (!result.hasNextPage) break;
        result = await nodesQuery.fetchNextPage();
        if (result.isError) break;
      }
    } finally {
      loadingAllRef.current = false;
      setLoadingAllNodes(false);
    }
  }
  // 状态与磁贴按 node_id 对齐；旧后端没有该接口时列表为空，磁贴统一显示 —。
  const nodeStatus = useMeNodeStatus();
  const statusItems = nodeStatus.data?.items ?? [];
  const statusById = nodeStatusById(statusItems);

  function updateFilter(patch: Partial<MeNodeFilterState>) {
    setFilter((current) => ({ ...current, ...patch }));
  }

  function clearFilters() {
    setFilter((current) => clearMeNodeFilters(current));
  }

  return (
    <Card data-slot="me-nodes-card" className="gap-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm font-medium">
          <ServerIcon className="size-4 text-muted-foreground" aria-hidden="true" />
          {t("me.nodes.title")}
        </CardTitle>
        <CardDescription className="text-xs">
          {t("me.nodes.desc")}
        </CardDescription>
        <CardAction>
          <Badge
            data-slot="me-nodes-count"
            variant="secondary"
            className="type-micro font-normal text-muted-foreground tabular-nums"
          >
            {nodesTotal}
          </Badge>
        </CardAction>
      </CardHeader>
      <CardContent>
        {nodes.length === 0 ? (
          <EmptyState
            icon={ServerIcon}
            title={
              unavailable
                ? t("me.nodes.unavailable")
                : noPackage
                  ? t("me.nodes.empty")
                  : t("me.nodes.emptyActive")
            }
            description={
              unavailable ? (
                <ContactAdminText text={t("me.nodes.unavailableDesc")} />
              ) : noPackage ? (
                <ContactAdminText text={t("me.nodes.emptyDesc")} />
              ) : (
                <ContactAdminText text={t("me.nodes.emptyActiveDesc")} />
              )
            }
          />
        ) : (
          <div className="space-y-3">
            {/*
              汇总放磁贴上方：在线 / 总数与平均延迟是整卡的事实，
              不随搜索 / 协议筛选变化；没有状态数据时整行不渲染。
            */}
            {statusItems.length > 0 ? (
              <NodeStatusSummary items={statusItems} />
            ) : null}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="relative min-w-0 flex-1">
                <SearchIcon
                  aria-hidden="true"
                  className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  data-slot="me-nodes-search"
                  type="search"
                  value={filter.query}
                  onChange={(event) => updateFilter({ query: event.target.value })}
                  placeholder={t("me.nodes.searchPlaceholder")}
                  aria-label={t("me.nodes.searchAria")}
                  className="h-8 ps-8 text-xs max-sm:h-10"
                />
              </div>
              <Select
                value={filter.sort}
                onValueChange={(value) =>
                  updateFilter({ sort: value as MeNodeSort })
                }
              >
                <SelectTrigger
                  size="sm"
                  data-slot="me-nodes-sort"
                  aria-label={t("me.nodes.sortAria")}
                  className="h-8 w-full text-xs max-sm:h-10! sm:w-[112px]"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  {ME_NODE_SORTS.map((option) => (
                    <SelectItem
                      key={option}
                      value={option}
                      className="text-xs"
                    >
                      {t(
                        option === "name"
                          ? "me.nodes.sortName"
                          : "me.nodes.sortProtocol",
                      )}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div
              role="group"
              aria-label={t("me.nodes.filterAria")}
              className="flex flex-wrap items-center gap-1.5"
            >
              <ProtocolChip
                label={t("me.nodes.filterAll")}
                value={null}
                count={nodes.length}
                active={filter.protocol === null}
                onSelect={(value) => updateFilter({ protocol: value })}
              />
              {facets.map((facet) => (
                <ProtocolChip
                  key={facet.protocol}
                  label={facet.protocol}
                  value={facet.protocol}
                  count={facet.count}
                  active={filter.protocol === facet.protocol}
                  onSelect={(value) => updateFilter({ protocol: value })}
                />
              ))}
              <span
                data-slot="me-nodes-filter-count"
                aria-live="polite"
                className="ms-auto ps-1 text-xs text-muted-foreground tabular-nums"
              >
                {t(countDescriptor.key, countDescriptor.params)}
              </span>
            </div>

            {filterPartial && filteredNodes.length > 0 ? (
              <div
                data-slot="me-nodes-filter-scope"
                role="status"
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-2.5 py-2 text-xs text-muted-foreground"
              >
                <span>
                  {t("me.nodes.filterScopePartial", {
                    loaded: nodes.length,
                    total: nodesTotal,
                  })}
                </span>
                <Button
                  data-slot="me-nodes-load-all"
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={
                    !hasNextNodesPage ||
                    loadingAllNodes ||
                    nodesQuery.isFetchingNextPage
                  }
                  onClick={() => void loadAllNodes()}
                >
                  {loadingAllNodes || nodesQuery.isFetchingNextPage ? (
                    <Loader2Icon className="animate-spin" aria-hidden="true" />
                  ) : null}
                  {loadingAllNodes || nodesQuery.isFetchingNextPage
                    ? t("me.nodes.pagination.loadingAll")
                    : t("me.nodes.pagination.loadAll")}
                </Button>
              </div>
            ) : null}

            {filteredNodes.length === 0 ? (
              <EmptyState
                icon={SearchXIcon}
                title={
                  filterPartial
                    ? t("me.nodes.noMatchScoped", {
                        loaded: nodes.length,
                        total: nodesTotal,
                      })
                    : t("me.nodes.noMatch")
                }
                description={
                  filterPartial ? t("me.nodes.noMatchScopedDesc") : undefined
                }
                action={
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {filterPartial && hasNextNodesPage ? (
                      <Button
                        data-slot="me-nodes-empty-load-all"
                        variant="outline"
                        size="sm"
                        disabled={
                          loadingAllNodes || nodesQuery.isFetchingNextPage
                        }
                        onClick={() => void loadAllNodes()}
                      >
                        {loadingAllNodes || nodesQuery.isFetchingNextPage ? (
                          <Loader2Icon
                            className="animate-spin"
                            aria-hidden="true"
                          />
                        ) : null}
                        {loadingAllNodes || nodesQuery.isFetchingNextPage
                          ? t("me.nodes.pagination.loadingAll")
                          : t("me.nodes.pagination.loadAll")}
                      </Button>
                    ) : null}
                    <Button
                      data-slot="me-nodes-clear"
                      variant="outline"
                      size="sm"
                      onClick={clearFilters}
                    >
                      {t("me.nodes.clearFilters")}
                    </Button>
                  </div>
                }
              />
            ) : (
              <ul
                data-slot="me-nodes-grid"
                className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3"
              >
                {filteredNodes.map((node) => (
                  <li
                    key={node.id}
                    data-slot="me-node-tile"
                    tabIndex={0}
                    className="group min-w-0 rounded-lg border border-border bg-muted/20 p-3 transition-colors duration-150 hover:border-primary/30 hover:bg-muted/40 focus-visible:border-primary/40 focus-visible:bg-muted/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span
                        className="line-clamp-2 min-w-0 break-words text-sm font-medium leading-snug"
                        title={node.name}
                      >
                        {node.name}
                      </span>
                      <Badge
                        variant="outline"
                        className="shrink-0 border-transparent bg-primary/10 type-micro font-normal text-primary"
                      >
                        {node.protocol}
                      </Badge>
                    </div>
                    <span className="mt-1.5 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                      <ServerIcon className="size-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">
                        {node.server_name || "—"}
                      </span>
                    </span>
                    {/*
                      订阅里实际使用的连接端点。单行 + truncate 保证长地址不会撑破
                      磁贴；完整值始终在 title 里。地址缺失 / 端口非法时显示「—」，
                      不回退到服务器名或内网地址。
                    */}
                    <span
                      data-slot="me-node-endpoint"
                      className="mt-1 block min-w-0 truncate font-mono text-xs tabular-nums text-muted-foreground"
                      title={nodeTargetEndpoint(node)}
                    >
                      {nodeTargetEndpoint(node)}
                    </span>
                    <NodeStatusRow status={statusById.get(node.id)} />
                  </li>
                ))}
              </ul>
            )}

            {nodesPaged ? (
              <>
                <nav
                data-slot="me-nodes-pagination"
                data-shown={nodes.length}
                data-total={nodesTotal}
                aria-label={t("me.nodes.pagination.aria")}
                className="flex flex-col items-start gap-2 border-t border-border pt-3 text-xs sm:flex-row sm:items-center sm:justify-between"
              >
                <span
                  data-slot="me-nodes-pagination-count"
                  className="tnum text-muted-foreground"
                >
                  {t("me.nodes.pagination.loaded", {
                    shown: nodes.length,
                    total: nodesTotal,
                  })}
                </span>
                {hasNextNodesPage ? (
                  <Button
                    data-slot="me-nodes-load-more"
                    variant="outline"
                    size="sm"
                    disabled={
                      nodesQuery.isFetchingNextPage || loadingAllNodes
                    }
                    onClick={() => void nodesQuery.fetchNextPage()}
                    aria-label={t("me.nodes.pagination.loadMoreAria", {
                      remaining: nodesTotal - nodes.length,
                    })}
                    aria-busy={nodesQuery.isFetchingNextPage}
                  >
                    {nodesQuery.isFetchingNextPage ? (
                      <Loader2Icon
                        className="animate-spin"
                        aria-hidden="true"
                      />
                    ) : null}
                    {nodesQuery.isFetchingNextPage
                      ? t("me.nodes.pagination.loadingMore")
                      : nodesQuery.isFetchNextPageError
                        ? t("me.nodes.pagination.retryLoadMore")
                        : t("me.nodes.pagination.loadMore", {
                            remaining: nodesTotal - nodes.length,
                          })}
                  </Button>
                ) : (
                  <span
                    ref={allNodesLoadedRef}
                    data-slot="me-nodes-all-loaded"
                    role="status"
                    tabIndex={-1}
                    className="rounded text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  >
                    {t("me.nodes.pagination.allLoaded")}
                  </span>
                )}
                </nav>
                {nodesQuery.isFetchNextPageError ? (
                  <p
                    data-slot="me-nodes-load-error"
                    role="alert"
                    className="text-xs text-destructive"
                  >
                    {t("me.nodes.pagination.loadMoreError")}
                  </p>
                ) : null}
              </>
            ) : null}
          </div>
        )}
        {unavailableCount > 0 ? (
          <p className="mt-3 text-xs text-muted-foreground">
            {t(
              unavailableCount === 1
                ? "me.nodes.unavailableCountOne"
                : "me.nodes.unavailableCount",
              { n: unavailableCount },
            )}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

/** 我的订阅：订阅链接（格式 / 客户端 / 复制 / 二维码 / 重置）+ 节点搜索与筛选。 */
export default function MeSubscriptionPage() {
  useI18n();
  const applyWatch = useApplyPendingWatcher();
  const summary = useMeShellSummary();
  const [resetOpen, setResetOpen] = useState(false);
  const resetFocus = useFocusReturn<HTMLButtonElement>();

  return (
    <div className="space-y-4">
      <ApplyPendingNotice watcher={applyWatch} />
      <SubscriptionCard
        summary={summary}
        onReset={(trigger) => {
          resetFocus.remember(trigger);
          setResetOpen(true);
        }}
      />
      <NodesCard summary={summary} />
      <ResetSubscriptionDialog
        open={resetOpen}
        onOpenChange={(next) => {
          setResetOpen(next);
          if (!next) resetFocus.restore();
        }}
        username={summary.user.username}
      />
    </div>
  );
}
