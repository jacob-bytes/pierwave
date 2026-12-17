import { lazy, Suspense, useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import {
  ArrowLeftIcon,
  MoreHorizontalIcon,
  NetworkIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SendIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import {
  EmptyState,
  ListError,
  ListErrorRow,
  MobileDataCard,
  PageHeader,
  SkeletonCard,
  SkeletonTable,
} from "@/components/common";
import { DeleteNodeDialog } from "@/components/nodes/DeleteNodeDialog";
import { NodeFormDialog } from "@/components/nodes/NodeFormDialog";
import {
  NodeProblemBadges,
  visibleNodeProblems,
} from "@/components/nodes/NodeProblemBadges";
import {
  NodeTcpingAction,
  NodeTcpingResult,
} from "@/components/nodes/NodeTcping";
import { SsMethodBadge } from "@/components/nodes/SsMethodBadge";
import { ApplyStatusSection } from "@/components/servers/ApplyStatus";
import { SpeedLimitBadge } from "@/components/SpeedLimitBadge";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  ApiError,
  type Node,
  type NodeTraffic,
} from "@/lib/api";
import {
  APPLY_FOLLOW_TIMEOUT_MS,
  APPLY_POLL_INTERVAL_MS,
  applyProgressError,
  applyWatchPhase,
  type ApplyWatch,
} from "@/lib/applyProgress";
import { errorText } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import {
  nodeSummary,
  realityPrivateKeyIssue,
} from "@/lib/protocols";
import { portPairLabel } from "@/lib/publicPort";
import { isSpeedLimited } from "@/lib/speed";
import {
  clampNodePage,
  hasNodeFilters,
  NODE_PAGE_SIZE,
  nodePageCount,
  nodePageSummary,
  parseNodeFilters,
  serializeNodeFilters,
} from "@/lib/nodeFilters";
import {
  useApplyServer,
  useNodePage,
  useNodeTraffic,
  useServers,
  useTcpingNode,
  useUpdateNode,
} from "@/lib/queries";
import {
  beginTcping,
  failTcping,
  isTcpingLoading,
  settleTcping,
  type TcpingState,
} from "@/lib/tcping";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { useIsDesktop } from "@/lib/useIsDesktop";
import { t, useI18n } from "@/i18n";

const COLUMN_COUNT = 7;
const TRAFFIC_DAYS = 7;
/** 空状态；每行结果由页面级 map 保留，筛选/刷新列表都不会丢。 */
const IDLE_TCPING: TcpingState = { status: "idle" };

/** 详情 Sheet 含趋势图，按需加载，避免图表进入节点列表的同步依赖。 */
const NodeTrafficSheet = lazy(() =>
  import("@/components/nodes/NodeTrafficSheet").then((module) => ({
    default: module.NodeTrafficSheet,
  })),
);

function nodeChangedAt(node: Node): number {
  return node.updated_at ?? node.created_at;
}

/**
 * 节点名称单元格的 title：名称 + 标签 / 地区 / 额外标签。
 *
 * 40px 行高里只保留名称与 tag 可见，地区与额外标签收进这里，
 * 不额外占一行（信息仍可悬停查看）。
 */
function nodeMetaTitle(node: Node): string {
  return [node.name, node.tag, node.region, ...(node.tags ?? [])]
    .filter((part): part is string => Boolean(part && String(part).trim()))
    .join(" · ");
}

/** 窄屏卡片副标题：标签 / 地区 / 额外标签，不含名称本身。 */
function nodeCardMeta(node: Node): string | undefined {
  const parts = [node.tag, node.region, ...(node.tags ?? [])]
    .map((part) => (part ? String(part).trim() : ""))
    .filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** 列表里的「7 天流量」单元格：点击打开详情 Sheet。 */
function NodeTrafficCell({
  node,
  traffic,
  loading,
  errorTitle,
  onOpen,
}: {
  node: Node;
  traffic?: NodeTraffic;
  loading: boolean;
  errorTitle?: string;
  onOpen: () => void;
}) {
  if (loading) {
    return (
      <div className="flex flex-col gap-1.5 px-2 py-1">
        <Skeleton className="h-3.5 w-14" />
        <Skeleton className="h-2.5 w-24" />
      </div>
    );
  }

  const weighted = traffic?.weighted ?? 0;
  const hasTraffic = weighted > 0;
  const title = errorTitle
    ? errorTitle
    : hasTraffic && traffic
      ? `${t("trafficChart.downlink")} ${formatBytes(traffic.downlink)} · ${t("trafficChart.uplink")} ${formatBytes(traffic.uplink)}`
      : t("nodes.traffic.noTraffic");

  return (
    <button
      type="button"
      title={title}
      aria-label={t("nodes.traffic.openAria", { name: node.name })}
      onClick={onOpen}
      className="-mx-2 ml-auto flex items-center justify-end gap-1.5 rounded-md px-2 py-1 text-right transition-colors duration-150 hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      <span
        className={cn(
          "font-mono text-xs tabular-nums",
          hasTraffic ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {hasTraffic ? formatBytes(weighted) : "—"}
      </span>
      {hasTraffic && traffic ? (
        <span className="font-mono type-micro whitespace-nowrap text-muted-foreground">
          ↓ {formatBytes(traffic.downlink)} · ↑ {formatBytes(traffic.uplink)}
        </span>
      ) : null}
    </button>
  );
}

function EmptyRow({ onCreate }: { onCreate: () => void }) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={COLUMN_COUNT} className="px-4 py-8">
        <EmptyState
          size="sm"
          icon={NetworkIcon}
          title={t("nodes.emptyTitle")}
          description={t("nodes.emptyDesc")}
          action={
            <Button variant="outline" size="sm" onClick={onCreate}>
              <PlusIcon className="size-3.5" />
              {t("nodes.emptyAction")}
            </Button>
          }
        />
      </TableCell>
    </TableRow>
  );
}

function NodeEnabledSwitch({
  serverId,
  node,
  showLabel = true,
  onApplyPending,
}: {
  serverId: string;
  node: Node;
  showLabel?: boolean;
  onApplyPending?: (version: number) => void;
}) {
  const update = useUpdateNode(serverId);
  const enabled = Boolean(node.enabled);

  return (
    <div
      data-slot="node-enabled-switch"
      className="inline-flex w-auto shrink-0 items-center gap-2"
    >
      <Switch
        size="sm"
        className="shrink-0"
        checked={enabled}
        disabled={update.isPending}
        aria-label={t("nodes.toggleAria", {
          action: enabled
            ? t("nodes.disableAction")
            : t("nodes.enableAction"),
          name: node.name,
        })}
        onCheckedChange={(checked) => {
          update.mutate(
            { id: node.id, input: { enabled: checked } },
            {
              onSuccess: (result) => {
                if (result.applied === false) {
                  if (typeof result.config_version === "number") {
                    onApplyPending?.(result.config_version);
                  }
                  toast.warning(
                    t("nodes.form.applyPending", { name: node.name }),
                  );
                } else {
                  toast.success(
                    checked
                      ? t("nodes.enabledToast", { name: node.name })
                      : t("nodes.disabledToast", { name: node.name }),
                  );
                }
              },
              onError: (error) => {
                toast.error(
                  errorText(error, t("nodes.toggleError")),
                );
              },
            },
          );
        }}
      />
      {showLabel ? (
        <span className="text-xs text-muted-foreground">
          {enabled ? t("common.enabled") : t("common.disabled")}
        </span>
      ) : null}
    </div>
  );
}

/** 节点行常驻的 REALITY 私钥问题徽标；字段缺失 / 解码失败都提示。 */
function NodeRealityIssueBadge({ node }: { node: Node }) {
  const issue = realityPrivateKeyIssue(node);
  if (!issue) return null;
  const text = t(
    issue === "missing"
      ? "nodes.issues.realityPrivateKeyMissing"
      : "nodes.issues.realityPrivateKeyInvalid",
  );
  return (
    <Badge
      variant="outline"
      data-slot="node-reality-issue"
      data-issue={issue}
      title={t("nodes.issues.realityPrivateKeyHint")}
      aria-label={text}
      className="h-5 shrink-0 gap-1 border-destructive/30 bg-destructive/10 px-1.5 type-micro font-normal text-destructive"
    >
      <TriangleAlertIcon className="size-3" aria-hidden="true" />
      {text}
    </Badge>
  );
}

export default function NodesPage() {
  useI18n();
  const isDesktop = useIsDesktop();
  const { id: serverId = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  // 写接口返回 apply_pending 后继续轮询服务器列表，直到该版本有结论。
  const [applyWatch, setApplyWatch] = useState<ApplyWatch | null>(null);
  const [applyWatchNow, setApplyWatchNow] = useState(() => Date.now());
  const applyWatchTimedOut =
    applyWatch !== null &&
    applyWatchNow - applyWatch.startedAt >= APPLY_FOLLOW_TIMEOUT_MS;
  const servers = useServers(
    applyWatch && !applyWatchTimedOut ? APPLY_POLL_INTERVAL_MS : undefined,
  );
  // 筛选与页码都放在 URL 里：可收藏、刷新保持；`?tag=&region=&page=`。
  const filters = parseNodeFilters(searchParams);
  // 输入框 → 300ms 防抖 → 请求；页码变化不带防抖（翻页要立刻响应）。
  const [debouncedTag, setDebouncedTag] = useState(filters.tag);
  const [debouncedRegion, setDebouncedRegion] = useState(filters.region);
  const nodes = useNodePage(serverId, {
    tag: debouncedTag,
    region: debouncedRegion,
    page: filters.page,
    perPage: NODE_PAGE_SIZE,
  });
  const traffic = useNodeTraffic(serverId, TRAFFIC_DAYS);
  const apply = useApplyServer(serverId);

  const [formState, setFormState] = useState<{
    mode: "create" | "edit";
    node?: Node;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Node | null>(null);
  const [trafficTarget, setTrafficTarget] = useState<Node | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  // TCPing 结果不落库、不轮询；按节点 id 保留到下次刷新页面。
  const [tcpingStates, setTcpingStates] = useState<Record<string, TcpingState>>(
    {},
  );
  const tcping = useTcpingNode();

  const server = servers.data?.find((item) => item.id === serverId);
  const applyWatchPhaseValue = applyWatch
    ? applyWatchPhase(applyWatch, server, applyWatchNow)
    : null;

  function trackApplyPending(version: number) {
    setApplyWatch({ version, startedAt: Date.now() });
    setApplyWatchNow(Date.now());
  }

  useEffect(() => {
    if (!applyWatch || applyWatchPhaseValue !== "pending") return;
    const timer = window.setInterval(() => setApplyWatchNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [applyWatch, applyWatchPhaseValue]);

  useEffect(() => {
    if (!applyWatch) return;
    if (applyWatchPhaseValue === "ok") {
      toast.success(t("nodes.watch.successToast", { version: applyWatch.version }));
      setApplyWatch(null);
    } else if (applyWatchPhaseValue === "failed") {
      toast.error(
        t("nodes.watch.failedToast", {
          version: applyWatch.version,
          error: applyProgressError(server) ?? t("nodes.watch.noError"),
        }),
      );
      setApplyWatch(null);
    }
  }, [applyWatch, applyWatchPhaseValue, server, t]);

  const items = nodes.data?.items ?? [];
  const total = nodes.data?.total ?? 0;
  const pages = nodePageCount(total, NODE_PAGE_SIZE);
  const pageSummary = nodePageSummary(filters.page, NODE_PAGE_SIZE, total);
  const filtersActive = hasNodeFilters(filters);
  const showError = nodes.isError && !nodes.data;
  const errorMessage = errorText(
    nodes.error,
    t("nodes.loadError"),
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedTag(filters.tag);
      setDebouncedRegion(filters.region);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [filters.tag, filters.region]);

  // 数据变化后纠偏页码：删除节点 / 收窄筛选导致当前页越界时回到最后一页。
  useEffect(() => {
    if (!nodes.data) return;
    const lastPage = nodePageCount(nodes.data.total, NODE_PAGE_SIZE);
    if (filters.page > lastPage) {
      setSearchParams(
        serializeNodeFilters({ ...filters, page: lastPage }),
        { replace: true },
      );
    }
  }, [nodes.data, filters.page, filters.tag, filters.region, setSearchParams]);

  function updateFilters(next: Partial<typeof filters>) {
    setSearchParams(
      serializeNodeFilters({
        tag: next.tag ?? filters.tag,
        region: next.region ?? filters.region,
        page: next.page ?? filters.page,
      }),
      { replace: true },
    );
  }

  function clearFilters() {
    setDebouncedTag("");
    setDebouncedRegion("");
    setSearchParams(serializeNodeFilters({ tag: "", region: "", page: 1 }), {
      replace: true,
    });
  }

  function goToPage(nextPage: number) {
    setSearchParams(
      serializeNodeFilters({
        ...filters,
        page: clampNodePage(nextPage, total, NODE_PAGE_SIZE),
      }),
    );
  }

  const trafficByNode = new Map<string, NodeTraffic>(
    (traffic.data ?? []).map((item) => [item.node_id, item]),
  );
  const trafficErrorTitle = traffic.isError
    ? traffic.error instanceof ApiError && traffic.error.status === 404
      ? t("nodes.traffic.notReady")
      : errorText(traffic.error, t("nodes.traffic.loadError"))
    : undefined;

  function handleTcping(node: Node) {
    const current = tcpingStates[node.id] ?? IDLE_TCPING;
    if (isTcpingLoading(current)) return;

    setTcpingStates((previous) => ({
      ...previous,
      [node.id]: beginTcping(previous[node.id] ?? IDLE_TCPING),
    }));
    tcping.mutate(node.id, {
      onSuccess: (result) => {
        // 不可达也是正常 200 结果，统一走 settle，不会误报成请求失败。
        setTcpingStates((previous) => ({
          ...previous,
          [node.id]: settleTcping(result),
        }));
      },
      onError: (error) => {
        setTcpingStates((previous) => ({
          ...previous,
          [node.id]: failTcping(
            errorText(error, t("nodes.tcping.failureFallback")),
          ),
        }));
      },
    });
  }

  function handleApply() {
    if (!serverId || apply.isPending) return;

    apply.mutate(undefined, {
      onSuccess: (result) => {
        const nextWarnings = Array.isArray(result.warnings)
          ? result.warnings.filter((warning) => warning.trim().length > 0)
          : [];
        setWarnings(nextWarnings);
        toast.success(t("nodes.applySuccess", { version: result.config_version }), {
          description:
            nextWarnings.length > 0
              ? t("nodes.applyWarnings", { n: nextWarnings.length })
              : undefined,
        });
      },
      onError: (error) => {
        toast.error(errorText(error, t("nodes.applyError")));
      },
    });
  }

  /** 桌面行与窄屏卡片共用同一份操作菜单。 */
  function renderNodeActions(node: Node) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("nodes.actionsAria", { name: node.name })}
          >
            <MoreHorizontalIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-36">
          <DropdownMenuItem onSelect={() => setFormState({ mode: "edit", node })}>
            <PencilIcon className="size-3.5" />
            {t("common.edit")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => setDeleteTarget(node)}
          >
            <Trash2Icon className="size-3.5" />
            {t("common.delete")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  /**
   * 窄屏卡片：名称 / 协议 / 启用状态 / 操作常驻，端口、流量、更新时间收进「更多」。
   *
   * 折叠复用 `MobileDataCard` 的 `moreFields`，与服务器页同一套交互；
   * 探测结果只在有结果时占位置，idle / loading 不留空白边框。
   */
  function renderNodeCard(node: Node) {
    const tcpingState = tcpingStates[node.id] ?? IDLE_TCPING;
    const realityIssue = realityPrivateKeyIssue(node);
    const problems = visibleNodeProblems(node);

    return (
      <MobileDataCard
        key={node.id}
        title={node.name}
        subtitle={nodeCardMeta(node)}
        subtitleMono={false}
        actions={
          <>
            <NodeTcpingAction
              node={node}
              state={tcpingState}
              onProbe={() => handleTcping(node)}
            />
            {renderNodeActions(node)}
          </>
        }
        fields={[
          {
            label: t("nodes.columns.enabled"),
            value: (
              <NodeEnabledSwitch
                serverId={serverId}
                node={node}
                showLabel={false}
                onApplyPending={trackApplyPending}
              />
            ),
          },
          ...(realityIssue
            ? [
                {
                  label: t("nodes.issues.label"),
                  value: <NodeRealityIssueBadge node={node} />,
                },
              ]
            : []),
          ...(problems.length > 0
            ? [
                {
                  label: t("nodes.issues.label"),
                  value: (
                    <span className="flex flex-wrap justify-end gap-1">
                      <NodeProblemBadges node={node} />
                    </span>
                  ),
                },
              ]
            : []),
          {
            label: t("nodes.columns.protocol"),
            value: (
              <span className="inline-flex flex-wrap items-center justify-end gap-1">
                <Badge
                  variant="outline"
                  className="font-mono type-micro font-normal text-muted-foreground"
                >
                  {nodeSummary(node.protocol, node.transport, node.security)}
                </Badge>
                <SsMethodBadge node={node} />
              </span>
            ),
          },
        ]}
        moreFields={[
          {
            label: t("nodes.columns.port"),
            value: (
              <span
                className="font-mono tabular-nums text-muted-foreground"
                title={
                  node.public_port == null
                    ? undefined
                    : t("nodes.portPairTitle")
                }
              >
                {portPairLabel(node.port, node.public_port)}
              </span>
            ),
          },
          {
            label: t("nodes.traffic.column"),
            value: (
              <NodeTrafficCell
                node={node}
                traffic={trafficByNode.get(node.id)}
                loading={traffic.isPending}
                errorTitle={trafficErrorTitle}
                onOpen={() => setTrafficTarget(node)}
              />
            ),
          },
          ...(isSpeedLimited(node.bandwidth_kbps)
            ? [
                {
                  label: t("nodes.speedLimit.label"),
                  value: <SpeedLimitBadge kbps={node.bandwidth_kbps} />,
                },
              ]
            : []),
          {
            label: t("nodes.columns.updatedAt"),
            value: (
              <span
                className="text-muted-foreground"
                title={formatAbsoluteTime(nodeChangedAt(node))}
              >
                {formatRelativeTime(nodeChangedAt(node))}
              </span>
            ),
          },
        ]}
        children={
          tcpingState.status === "success" || tcpingState.status === "failure" ? (
            <NodeTcpingResult state={tcpingState} />
          ) : undefined
        }
      />
    );
  }

  // TooltipProvider 只在本页：Radix Tooltip 不进入应用根部，避免首屏 chunk 变大。
  return (
    <TooltipProvider delayDuration={200}>
    <div className="animate-enter space-y-6">
      <div className="space-y-2">
        <Link
          to="/servers"
          className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
        >
          <ArrowLeftIcon className="size-3" />
          {t("nodes.backServers")}
        </Link>
        <PageHeader
          title={
            <span className="flex min-w-0 items-center gap-2">
              <span className="shrink-0">{t("nodes.title")}</span>
              <span className="text-muted-foreground">·</span>
              {servers.isPending ? (
                <Skeleton className="h-5 w-32" />
              ) : (
                <span className="truncate">
                  {server?.name ?? t("nodes.unknownServer")}
                </span>
              )}
              {server ? (
                <Badge
                  variant="secondary"
                  title={t("servers.detail.configVersion")}
                  className="font-mono type-micro font-normal text-muted-foreground"
                >
                  {t("servers.configVersion", {
                    version: server.config_version,
                  })}
                </Badge>
              ) : null}
            </span>
          }
          description={t("nodes.subtitle")}
          actions={
            <>
              <Button
                variant="outline"
                onClick={() => setFormState({ mode: "create" })}
                disabled={!serverId}
              >
                <PlusIcon className="size-4" />
                {t("nodes.add")}
              </Button>
              <Button
                onClick={handleApply}
                disabled={!serverId || apply.isPending}
              >
                {apply.isPending ? (
                  <RefreshCwIcon className="animate-spin" />
                ) : (
                  <SendIcon />
                )}
                {apply.isPending ? t("nodes.applying") : t("nodes.apply")}
              </Button>
            </>
          }
        />
      </div>

      {warnings.length > 0 ? (
        <Alert className="border-warning/40 bg-warning/5 text-warning">
          <TriangleAlertIcon />
          <AlertTitle>
            {t("nodes.warningsTitle", { n: warnings.length })}
          </AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-1 pl-4 text-warning/90">
              {warnings.map((warning, index) => (
                <li key={`${index}-${warning}`}>{warning}</li>
              ))}
            </ul>
          </AlertDescription>
          <AlertAction>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t("nodes.closeWarning")}
              onClick={() => setWarnings([])}
            >
              <XIcon />
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      {applyWatch &&
      (applyWatchPhaseValue === "pending" ||
        applyWatchPhaseValue === "timeout") ? (
        <Alert
          data-slot="apply-watch"
          data-phase={applyWatchPhaseValue}
          variant={applyWatchPhaseValue === "timeout" ? "destructive" : "default"}
          className={
            applyWatchPhaseValue === "timeout"
              ? "border-destructive/40 bg-destructive/5 text-destructive"
              : "border-warning/40 bg-warning/5 text-warning"
          }
        >
          <TriangleAlertIcon />
          <AlertTitle>
            {applyWatchPhaseValue === "timeout"
              ? t("nodes.watch.timeoutTitle", { version: applyWatch.version })
              : t("nodes.watch.pendingTitle", { version: applyWatch.version })}
          </AlertTitle>
          <AlertDescription
            className={
              applyWatchPhaseValue === "timeout"
                ? "text-destructive"
                : "text-warning/90"
            }
          >
            {applyWatchPhaseValue === "timeout"
              ? t("nodes.watch.timeoutDesc", { version: applyWatch.version })
              : t("nodes.watch.pendingDesc")}
          </AlertDescription>
        </Alert>
      ) : null}

      {server ? <ApplyStatusSection server={server} /> : null}

      <Card className="gap-0 overflow-hidden">
        <CardHeader className="border-b border-border">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <CardTitle className="flex items-center gap-2 text-sm font-medium">
              {t("nodes.list")}
              {nodes.data ? (
                <Badge
                  variant="secondary"
                  className="font-mono type-micro font-normal text-muted-foreground"
                  title={t("nodes.listTotalTitle")}
                >
                  {total}
                </Badge>
              ) : null}
              {nodes.data && !showError ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t("nodes.pageStatus", {
                    page: pageSummary.page,
                    pages: pageSummary.pages,
                  })}
                </span>
              ) : null}
            </CardTitle>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={filters.tag}
                onChange={(event) => updateFilters({ tag: event.target.value, page: 1 })}
                placeholder={t("nodes.filterTagPlaceholder")}
                aria-label={t("nodes.filterTag")}
                className="h-8 w-32"
              />
              <Input
                value={filters.region}
                onChange={(event) =>
                  updateFilters({ region: event.target.value, page: 1 })
                }
                placeholder={t("nodes.filterRegionPlaceholder")}
                aria-label={t("nodes.filterRegion")}
                className="h-8 w-28"
              />
              {filtersActive ? (
                <Button variant="ghost" size="sm" onClick={clearFilters}>
                  <XIcon className="size-3.5" />
                  {t("nodes.clearFilters")}
                </Button>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                onClick={() => void nodes.refetch()}
                disabled={nodes.isFetching}
              >
                <RefreshCwIcon
                  className={cn(
                    "size-3.5",
                    nodes.isFetching && "animate-spin",
                  )}
                />
                {t("common.refresh")}
              </Button>
            </div>
          </div>
          <CardDescription className="text-xs">
            {t("nodes.desc")}
          </CardDescription>
        </CardHeader>

        <CardContent className="p-0" aria-busy={nodes.isPending}>
          {nodes.isPending && isDesktop ? (
            <SkeletonTable rows={5} columns={COLUMN_COUNT} />
          ) : null}
          {nodes.isPending && !isDesktop ? (
            <div className="space-y-3 p-3">
              {Array.from({ length: 3 }).map((_, index) => (
                <SkeletonCard key={index} lines={4} />
              ))}
            </div>
          ) : null}
          {isDesktop ? (
          <div className={cn(nodes.isPending && "hidden")}>
          <Table className="min-w-0 xl:min-w-[900px]">
            <TableCaption className="sr-only">{t("nodes.tableCaption")}</TableCaption>
            <TableHeader className="bg-muted/30">
              <TableRow>
                {[
                  { label: t("nodes.columns.name") },
                  { label: t("nodes.columns.protocol") },
                  { label: t("nodes.columns.port") },
                  {
                    label: t("nodes.traffic.column"),
                    title: t("nodes.traffic.columnHint"),
                  },
                  { label: t("nodes.columns.enabled") },
                  { label: t("nodes.columns.updatedAt") },
                  { label: t("nodes.columns.actions") },
                ].map(({ label, title }, index) => (
                  <TableHead
                    key={label}
                    sticky={
                      index === 0
                        ? "left"
                        : index === COLUMN_COUNT - 1
                          ? "right"
                          : undefined
                    }
                    title={title}
                    className={cn(
                      "h-9 px-4 text-xs font-medium tracking-wide text-muted-foreground",
                      // 端口与 7 天流量是数值列：与数字同侧右对齐。
                      (index === 2 || index === 3) && "text-right",
                      // 1024 侧栏展开后只有约 736px：端口 / 流量 / 更新时间是
                      // 次要列，xl（1440）起恢复显示；390 仍走移动卡片。
                      (index === 2 || index === 3 || index === 5) &&
                        "hidden xl:table-cell",
                    )}
                  >
                    {label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {showError ? (
                <ListErrorRow
                  colSpan={COLUMN_COUNT}
                  title={t("nodes.loadFailed")}
                  message={errorMessage}
                  retrying={nodes.isFetching}
                  onRetry={() => void nodes.refetch()}
                />
              ) : items.length === 0 ? (
                filtersActive ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={COLUMN_COUNT} className="px-4 py-8">
                      <EmptyState
                        size="sm"
                        icon={NetworkIcon}
                        title={t("nodes.filteredEmptyTitle")}
                        description={t("nodes.filteredEmptyDesc")}
                        action={
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={clearFilters}
                          >
                            {t("nodes.clearFilters")}
                          </Button>
                        }
                      />
                    </TableCell>
                  </TableRow>
                ) : (
                  <EmptyRow onCreate={() => setFormState({ mode: "create" })} />
                )
              ) : (
                items.map((node) => (
                  <TableRow key={node.id}>
                    <TableCell sticky="left" className="max-w-72 px-4">
                      {/* 40px 基线：名称 / 标签 / 探针同一行；SS 方法 / 限速徽标
                          与问题标记各自另起一行，不再和名称抢宽度（长徽标曾把
                          名称挤到几像素，SS 方法徽标是最长的一枚）。 */}
                      <div className="flex min-w-0 items-center gap-1.5">
                        <div
                          data-slot="node-name"
                          className="min-w-0 flex-1 truncate font-medium"
                          title={nodeMetaTitle(node)}
                        >
                          {node.name}
                        </div>
                        <span className="hidden shrink-0 truncate font-mono type-micro text-muted-foreground md:inline">
                          {node.tag}
                        </span>
                        <NodeTcpingAction
                          node={node}
                          state={tcpingStates[node.id] ?? IDLE_TCPING}
                          onProbe={() => handleTcping(node)}
                          className="shrink-0"
                        />
                      </div>
                      {node.protocol === "shadowsocks" ||
                      node.protocol === "ss" ||
                      isSpeedLimited(node.bandwidth_kbps) ? (
                        <div
                          data-slot="node-meta-row"
                          className="mt-1 flex min-w-0 flex-wrap items-center gap-1"
                        >
                          <SsMethodBadge node={node} />
                          <SpeedLimitBadge kbps={node.bandwidth_kbps} />
                        </div>
                      ) : null}
                      {visibleNodeProblems(node).length > 0 ||
                      realityPrivateKeyIssue(node) ? (
                        <div
                          data-slot="node-issue-row"
                          className="mt-1 flex min-w-0 flex-wrap items-center gap-1"
                        >
                          <NodeRealityIssueBadge node={node} />
                          <NodeProblemBadges node={node} />
                        </div>
                      ) : null}
                      {/* 移动端行内空间不足：tag / 地区 / 额外标签与探测结果放到下一行，
                          md 以上收进同一行或 title，保持 40px 行高。 */}
                      <div className="mt-0.5 flex items-center gap-1 font-mono type-micro text-muted-foreground md:hidden">
                        <span className="truncate">{node.tag}</span>
                        {node.region ? (
                          <Badge
                            variant="outline"
                            className="h-4 border-border/70 px-1 font-mono text-[11px] font-normal"
                          >
                            {node.region}
                          </Badge>
                        ) : null}
                        {(node.tags ?? []).map((tag) => (
                          <span
                            key={tag}
                            className="rounded-full bg-muted px-1.5 text-[11px]"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                      <NodeTcpingResult
                        state={tcpingStates[node.id] ?? IDLE_TCPING}
                        className="mt-0.5 md:hidden"
                      />
                    </TableCell>
                    <TableCell className="px-4">
                      <Badge
                        variant="outline"
                        className="font-mono type-micro font-normal text-muted-foreground"
                      >
                        {nodeSummary(
                          node.protocol,
                          node.transport,
                          node.security,
                        )}
                      </Badge>
                    </TableCell>
                    <TableCell className="hidden px-4 text-right font-mono text-xs tabular-nums text-muted-foreground xl:table-cell">
                      <span
                        title={
                          node.public_port == null
                            ? undefined
                            : t("nodes.portPairTitle")
                        }
                      >
                        {portPairLabel(node.port, node.public_port)}
                      </span>
                    </TableCell>
                    <TableCell className="hidden px-4 text-right xl:table-cell">
                      <NodeTrafficCell
                        node={node}
                        traffic={trafficByNode.get(node.id)}
                        loading={traffic.isPending}
                        errorTitle={trafficErrorTitle}
                        onOpen={() => setTrafficTarget(node)}
                      />
                    </TableCell>
                    <TableCell className="px-4">
                      <NodeEnabledSwitch
                        serverId={serverId}
                        node={node}
                        onApplyPending={trackApplyPending}
                      />
                    </TableCell>
                    <TableCell className="hidden px-4 text-xs text-muted-foreground xl:table-cell">
                      <span title={formatAbsoluteTime(nodeChangedAt(node))}>
                        {formatRelativeTime(nodeChangedAt(node))}
                      </span>
                    </TableCell>
                    <TableCell sticky="right" className="px-4">
                      {renderNodeActions(node)}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
          </div>
          ) : null}

          {!nodes.isPending && !isDesktop ? (
            <div className="space-y-3 p-3">
              {showError ? (
                <Card size="sm" className="py-0">
                  <ListError
                    title={t("nodes.loadFailed")}
                    message={errorMessage}
                    retrying={nodes.isFetching}
                    onRetry={() => void nodes.refetch()}
                  />
                </Card>
              ) : items.length === 0 ? (
                filtersActive ? (
                  <EmptyState
                    size="sm"
                    icon={NetworkIcon}
                    title={t("nodes.filteredEmptyTitle")}
                    description={t("nodes.filteredEmptyDesc")}
                    action={
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={clearFilters}
                      >
                        {t("nodes.clearFilters")}
                      </Button>
                    }
                  />
                ) : (
                  <EmptyState
                    size="sm"
                    icon={NetworkIcon}
                    title={t("nodes.emptyTitle")}
                    description={t("nodes.emptyDesc")}
                    action={
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setFormState({ mode: "create" })}
                      >
                        <PlusIcon className="size-3.5" />
                        {t("nodes.emptyAction")}
                      </Button>
                    }
                  />
                )
              ) : (
                items.map(renderNodeCard)
              )}
            </div>
          ) : null}

          {nodes.data && !showError ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4">
              <p className="text-xs text-muted-foreground tabular-nums">
                {t("nodes.pageRange", {
                  from: pageSummary.from,
                  to: pageSummary.to,
                  total: pageSummary.total,
                })}
              </p>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => goToPage(pageSummary.page - 1)}
                  disabled={pageSummary.page <= 1 || nodes.isFetching}
                >
                  {t("nodes.pagePrev")}
                </Button>
                <span className="min-w-16 text-center text-xs text-muted-foreground tabular-nums">
                  {t("nodes.pageStatus", {
                    page: pageSummary.page,
                    pages: pageSummary.pages,
                  })}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => goToPage(pageSummary.page + 1)}
                  disabled={pageSummary.page >= pages || nodes.isFetching}
                >
                  {t("nodes.pageNext")}
                </Button>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {formState ? (
        <NodeFormDialog
          key={`${formState.mode}-${formState.node?.id ?? "new"}`}
          open
          serverId={serverId}
          server={server}
          mode={formState.mode}
          node={formState.node}
          onApplyPending={trackApplyPending}
          onOpenChange={(open) => {
            if (!open) setFormState(null);
          }}
        />
      ) : null}

      {deleteTarget ? (
        <DeleteNodeDialog
          key={deleteTarget.id}
          open
          serverId={serverId}
          node={deleteTarget}
          onApplyPending={trackApplyPending}
          onOpenChange={(open) => {
            if (!open) setDeleteTarget(null);
          }}
        />
      ) : null}

      {trafficTarget ? (
        <Suspense fallback={null}>
          <NodeTrafficSheet
            key={trafficTarget.id}
            open
            node={trafficTarget}
            serverName={server?.name}
            onOpenChange={(open) => {
              if (!open) setTrafficTarget(null);
            }}
          />
        </Suspense>
      ) : null}
    </div>
    </TooltipProvider>
  );
}
