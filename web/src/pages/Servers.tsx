import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import {
  ArrowRightIcon,
  ArrowRightLeftIcon,
  ArrowUpCircleIcon,
  CheckIcon,
  CopyIcon,
  HistoryIcon,
  InfoIcon,
  KeyRoundIcon,
  Loader2Icon,
  MoreHorizontalIcon,
  NetworkIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ServerOffIcon,
  TerminalIcon,
  TrendingUpIcon,
  TriangleAlertIcon,
  Trash2Icon,
  Undo2Icon,
  WaypointsIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import {
  CopyButton,
  EmptyState,
  ListError,
  ListErrorRow,
  ListPagination,
  MobileDataCard,
  PageHeader,
  SkeletonCard,
  SkeletonTable,
} from "@/components/common";
import { AgentBatchUpgradeBar } from "@/components/servers/AgentBatchUpgradeBar";
import { AgentBatchUpgradeConfirmDialog } from "@/components/servers/AgentBatchUpgradeConfirmDialog";
import { AgentBatchUpgradeProgressDialog } from "@/components/servers/AgentBatchUpgradeProgressDialog";
import { AgentUpgradeCancelDialog } from "@/components/servers/AgentUpgradeCancelDialog";
import { AgentUpgradeDialog } from "@/components/servers/AgentUpgradeDialog";
import { AgentUpgradeHistoryDialog } from "@/components/servers/AgentUpgradeHistoryDialog";
import {
  ApplyStatusBadge,
  ApplyStatusSection,
} from "@/components/servers/ApplyStatus";
import { ApplyPendingNotice } from "@/components/servers/ApplyPendingWatcher";
import { NicBadge } from "@/components/servers/NicBadge";
import { NicField } from "@/components/servers/NicField";
import { ServerCommandsDialog } from "@/components/servers/ServerCommandsDialog";
import { DeleteServerDialog } from "@/components/servers/DeleteServerDialog";
import { ServerEditDialog } from "@/components/servers/ServerEditDialog";
import { ServerTokenResetDialog } from "@/components/servers/ServerTokenResetDialog";
import { ServerTrendSheet } from "@/components/servers/ServerTrendSheet";
import { PortPolicyFields } from "@/components/servers/PortPolicyFields";
import { BillingFields } from "@/components/servers/BillingFields";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { CreateServerResponse, Server } from "@/lib/api";
import {
  hasAgentIdentity,
  shortAgentInstanceId,
} from "@/lib/agentIdentity";
import { nodeSummary, protocolChips } from "@/lib/nodeServerCards";
import {
  displayAgentVersion,
  hasPendingAgentUpgrade,
  pendingAgentUpgradeError,
  summarizeAgentUpgradeError,
} from "@/lib/agentUpgrade";
import {
  batchSelectionState,
  canSelectForBatchUpgrade,
  pruneBatchSelection,
  selectableServerIds,
  toggleBatchSelection,
  togglePageSelection,
  type BatchSelectionState,
} from "@/lib/agentUpgradeBatch";
import { copyText } from "@/lib/clipboard";
import {
  countryCodeToFlag,
  countryDisplayName,
  isCountryCode,
  normalizeCountryCode,
} from "@/lib/country";
import { applySummary } from "@/lib/applyStatus";
import { errorText } from "@/lib/errors";
import { missingRequiredLabels } from "@/lib/formRequired";
import { formatBytes } from "@/lib/format";
import { formatRatePairText, rateParts } from "@/lib/netRate";
import { nicLabel, nicState } from "@/lib/nic";
import { pageSlice } from "@/lib/pagination";
import { isRunnableInstallCommand } from "@/lib/publicBase";
import {
  parsePortRangeInput,
  portPolicyLabel,
  portPolicySummary,
  portPolicyValue,
} from "@/lib/portPolicy";
import { useAllNodes, useCreateServer, useServers } from "@/lib/queries";
import { useApplyPendingWatcher } from "@/lib/useApplyPendingWatcher";
import {
  billingFieldForError,
  billingPayload,
  EMPTY_BILLING_FORM,
  translateBillingErrors,
  validateBillingForm,
  type BillingFieldErrors,
  type ServerBillingForm,
} from "@/lib/serverBilling";
import {
  LOAD_MEMORY_SEPARATOR,
  loadMemoryDisplay,
  memoryPercent as serverMemoryPercent,
} from "@/lib/serverMetrics";
import {
  GROUP_NAME_MAX_LENGTH,
  groupServers,
  normalizeGroupName,
} from "@/lib/serverGroups";
import {
  applyServerListFilters,
  GROUP_FILTER_ALL,
  GROUP_FILTER_UNGROUPED,
  isServiceDown,
  resolveCountryFilter,
} from "@/lib/serverListFilters";
import { parseServerIdsParam } from "@/lib/overviewScope";
import { isSpeedLimited } from "@/lib/speed";
import { SERVER_TABLE_COLUMN_KEYS, serverTableColumns } from "@/lib/tableColumns";
import { formatAbsoluteTime, formatRelativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { t, useI18n } from "@/i18n";
import { useIsDesktop } from "@/lib/useIsDesktop";
import { useUnsavedChangesGuard } from "@/lib/useUnsavedChangesGuard";
import { CountrySelect } from "@/components/common/CountrySelect";
import { UnsavedChangesAlert } from "@/components/common/UnsavedChangesAlert";
import { FormField } from "@/components/FormField";

const COLUMN_COUNT = SERVER_TABLE_COLUMN_KEYS.length;
/**
 * 后台服务器列表每页 50 行。
 *
 * 260 台一次渲染约 1.9 万个节点，表格首屏过长；分页后首屏只挂 50 行，
 * 批量选择跨页保留（见页内说明），筛选变化回到第一页。
 */
const SERVER_PAGE_SIZE = 50;
/** 心跳超过这个时长没有更新就不该再当作实时数据。 */
const HEARTBEAT_STALE_MS = 90_000;
const HEAD_CLASS =
  "h-9 px-2 text-xs font-medium tracking-wide text-muted-foreground";

function xrayModeLabel(mode: string): string {
  if (mode === "external") return t("servers.mode.external");
  if (mode === "embedded") return t("servers.mode.embedded");
  return mode;
}

type XrayState = "running" | "stopped" | "unknown";

const xrayMeta: Record<
  XrayState,
  { labelKey: string; dot: string; text: string; tone: DetailTone }
> = {
  running: {
    labelKey: "servers.xray.running",
    dot: "bg-success dark:bg-primary",
    text: "text-foreground dark:text-primary",
    tone: "success",
  },
  stopped: {
    labelKey: "servers.xray.stopped",
    dot: "bg-destructive",
    text: "text-destructive",
    tone: "destructive",
  },
  unknown: {
    labelKey: "servers.xray.unknown",
    dot: "bg-muted-foreground/40",
    text: "text-muted-foreground",
    tone: "muted",
  },
};

function xrayState(server: Server): XrayState {
  // 离线时健康数据是最后一次心跳的旧值，不再当作实时状态展示。
  if (server.status !== "online") return "unknown";
  if (server.xray_running === null) return "unknown";
  return server.xray_running ? "running" : "stopped";
}

function xrayTitle(server: Server, state: XrayState): string {
  if (server.status !== "online") return t("servers.xray.offlineTitle");
  if (state === "unknown") return t("servers.xray.unknownTitle");
  return state === "running"
    ? t("servers.xray.runningTitle")
    : t("servers.xray.stoppedTitle");
}

function StatusBadge({
  server,
  compact = false,
}: {
  server: Server;
  /** 移动卡片头部空间有限：只保留文字与底色，去掉图标。 */
  compact?: boolean;
}) {
  const online = server.status === "online";
  const serviceDown = isServiceDown(server);

  return (
    <Badge
      variant="outline"
      title={serviceDown ? t("servers.serviceAbnormalTitle") : undefined}
      className={cn(
        "font-normal",
        compact ? "gap-0 px-1.5" : "gap-1.5",
        serviceDown
          ? "border-transparent bg-destructive/10 text-destructive"
          : online
            ? "border-border bg-card text-foreground dark:border-transparent dark:bg-primary/10 dark:text-primary"
            : "border-transparent bg-muted text-muted-foreground",
      )}
    >
      {compact ? null : serviceDown ? (
        <TriangleAlertIcon className="size-3" aria-hidden="true" />
      ) : (
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 rounded-full",
            online
              ? "bg-success status-breathe dark:bg-primary"
              : "bg-muted-foreground/40",
          )}
        />
      )}
      {serviceDown
        ? t("servers.statusServiceDown")
        : online
          ? t("servers.statusOnline")
          : t("servers.statusOffline")}
    </Badge>
  );
}

function XrayStatus({ server }: { server: Server }) {
  const state = xrayState(server);
  const meta = xrayMeta[state];

  return (
    <span
      className={cn("inline-flex items-center gap-1.5 text-xs", meta.text)}
      title={xrayTitle(server, state)}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 rounded-full",
          meta.dot,
          state === "running" && "status-breathe",
        )}
      />
      {t(meta.labelKey)}
    </span>
  );
}

function agentVersionLabel(server: Server): string {
  return displayAgentVersion(server.agent_version) || "—";
}

function targetVersionLabel(server: Server): string {
  return displayAgentVersion(server.agent_target_version) || "—";
}

function memoryPercent(server: Server): number | null {
  return serverMemoryPercent(server.mem_used, server.mem_total);
}

type HeartbeatInfo = { text: string; stale: boolean; title: string };

function heartbeatInfo(healthAt: number | null): HeartbeatInfo {
  if (healthAt === null) {
    return {
      text: t("servers.heartbeatNone"),
      stale: false,
      title: t("servers.heartbeatNoneTitle"),
    };
  }

  const stale = Date.now() - healthAt * 1_000 > HEARTBEAT_STALE_MS;
  const absolute = formatAbsoluteTime(healthAt);
  return {
    text: formatRelativeTime(healthAt),
    stale,
    title: stale
      ? t("servers.heartbeatStale", { time: absolute })
      : t("servers.heartbeatLast", { time: absolute }),
  };
}

function HeartbeatText({ healthAt }: { healthAt: number | null }) {
  const info = heartbeatInfo(healthAt);

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 tabular-nums",
        info.stale && "text-warning",
      )}
      title={info.title}
    >
      {info.stale ? (
        <TriangleAlertIcon className="size-3" aria-hidden="true" />
      ) : null}
      {info.text}
    </span>
  );
}

function MemoryCell({ server }: { server: Server }) {
  const percent = memoryPercent(server);

  if (percent === null) {
    return (
      <span
        className="text-[13px] text-muted-foreground"
        title={t("servers.memoryNotReported")}
      >
        —
      </span>
    );
  }

  return (
    <div
      className="flex items-center justify-end gap-2"
      title={`${formatBytes(server.mem_used)} / ${formatBytes(server.mem_total)}`}
    >
      <Progress
        value={percent}
        aria-label={t("servers.memoryAria", {
          percent: Math.round(percent),
        })}
        className="h-1.5 w-20"
      />
      <span className="font-mono text-[13px] tabular-nums text-muted-foreground">
        {Math.round(percent)}%
      </span>
    </div>
  );
}

/**
 * 表格「负载 / 内存」合并单元格：只留数值，`/` 用 muted。
 *
 * 两条进度条都移除：进度条只是把百分比再画一遍，却会把数值推到单元格
 * 另一侧；左对齐后「值紧跟列头」比一条 1.5px 的细线更容易扫读。卡片视图
 * 仍用带进度条的 `MemoryCell`，字段保持独立。
 */
function LoadMemoryCell({ server }: { server: Server }) {
  const display = loadMemoryDisplay(
    server.load1,
    server.mem_used,
    server.mem_total,
  );
  const memoryTitle =
    display.percent === null
      ? t("servers.memoryNotReported")
      : `${formatBytes(server.mem_used)} / ${formatBytes(server.mem_total)}`;

  return (
    <span
      data-slot="server-load-memory"
      className="inline-flex items-baseline font-mono text-[13px] tabular-nums"
      title={`${t("servers.loadTitle")} · ${memoryTitle}`}
    >
      <span
        data-slot="load-memory-load"
        className={cn(display.load === "—" && "text-muted-foreground")}
      >
        {display.load}
      </span>
      <span
        data-slot="load-memory-slash"
        className="text-muted-foreground"
      >
        {LOAD_MEMORY_SEPARATOR}
      </span>
      <span
        data-slot="load-memory-memory"
        className="text-muted-foreground"
      >
        {display.memory}
      </span>
    </span>
  );
}

/**
 * 一个方向的速率：数值优先、单位弱化。
 *
 * `null` = 没有数据（旧 Agent / 首次心跳 / 回绕被丢弃），返回 `null` 让上层
 * 决定是否显示 `—`；真正测到的 0 会渲染成 `0 B/s`。
 */
function RatePartsView({ bps }: { bps: number | null | undefined }) {
  const parts = rateParts(bps);
  if (!parts) {
    return <span className="text-[13px] text-muted-foreground">—</span>;
  }
  return (
    <span className="inline-flex items-baseline gap-0.5 font-mono tabular-nums">
      <span className="text-[13px] text-foreground">{parts.value}</span>
      <span className="text-[13px] text-muted-foreground">{parts.unit}</span>
    </span>
  );
}

/** 速率的一行：箭头 muted，数值与单位沿用 `RatePartsView`。 */
function RateLine({
  direction,
  glyph,
  bps,
}: {
  direction: "tx" | "rx";
  glyph: string;
  bps: number | null | undefined;
}) {
  return (
    <span
      data-direction={direction}
      className="inline-flex items-center gap-1 whitespace-nowrap text-[13px] leading-[1.15]"
    >
      <span className="text-muted-foreground" aria-hidden="true">
        {glyph}
      </span>
      <RatePartsView bps={bps} />
    </span>
  );
}

/**
 * 「当前速率」单元格。
 *
 * 表格里用 `layout="stacked"`：上行（↑）在上、下行（↓）在下，两行 13px /
 * line-height 1.15，32px 左右就装得下，不会把 64px 的行撑高。卡片视图保留
 * 单行 `↓ … ↑ …` 的既有形态。
 *
 * 离线时最后一次心跳的速率已经过期，不再当作实时数据展示（与 Xray 状态同一
 * 口径）；两侧都没有有效速率时只显示一个 `—`，绝不写 0。
 */
function RateCell({
  server,
  layout = "inline",
}: {
  server: Server;
  layout?: "inline" | "stacked";
}) {
  const online = server.status === "online";
  const rx = online ? server.net_rx_bps : null;
  const tx = online ? server.net_tx_bps : null;
  const hasData = rateParts(rx) !== null || rateParts(tx) !== null;
  const title = online
    ? (formatRatePairText(rx, tx) ?? t("servers.detail.rateUnknown"))
    : t("servers.detail.rateOffline");

  if (!hasData) {
    return (
      <span
        className="inline-flex items-center text-[13px] text-muted-foreground"
        title={title}
      >
        —
      </span>
    );
  }

  if (layout === "stacked") {
    return (
      <span
        data-slot="server-rate"
        data-layout="stacked"
        className="inline-flex flex-col items-start whitespace-nowrap tabular-nums"
        title={t("servers.detail.rateHint")}
      >
        <RateLine direction="tx" glyph="↑" bps={tx} />
        <RateLine direction="rx" glyph="↓" bps={rx} />
      </span>
    );
  }

  return (
    <span
      className="inline-flex items-center justify-end gap-2 whitespace-nowrap"
      title={t("servers.detail.rateHint")}
    >
      <RateLine direction="rx" glyph="↓" bps={rx} />
      <RateLine direction="tx" glyph="↑" bps={tx} />
    </span>
  );
}

function VersionCell({ server }: { server: Server }) {
  const version = server.agent_version;
  const pending = hasPendingAgentUpgrade(server);
  const pendingError = pendingAgentUpgradeError(server);
  const latency = server.latency_ms;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className={cn(
            "font-mono text-[13px]",
            !version && "text-muted-foreground",
          )}
          title={
            version ? t("servers.agentVersion") : t("servers.agentVersionMissing")
          }
        >
          {agentVersionLabel(server)}
        </span>
        {pending ? (
          <Badge
            variant="outline"
            className="gap-1 border-transparent bg-warning/10 px-1.5 py-0 type-micro font-normal text-warning"
            title={t("servers.agentUpgrade.pendingTitle", {
              version: targetVersionLabel(server),
            })}
          >
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full bg-warning motion-safe:animate-pulse"
            />
            {t("servers.agentUpgrade.pendingBadge")}
          </Badge>
        ) : null}
        {pendingError ? (
          <Badge
            variant="outline"
            className="gap-1 border-transparent bg-destructive/10 px-1.5 py-0 type-micro font-normal text-destructive"
            title={t("servers.agentUpgrade.lastFailedTitle", {
              error: pendingError,
            })}
          >
            <TriangleAlertIcon className="size-3" aria-hidden="true" />
            {t("servers.agentUpgrade.lastFailedBadge")}
          </Badge>
        ) : null}
      </div>
      {/*
        英文列头更宽，第二行完整写「Config v0 · 42 ms latency」会把整张表
        撑出横向滚动；<1680px 只保留延迟，配置版本在更宽屏或详情里看。
      */}
      <span className="font-mono text-[13px] text-muted-foreground">
        <span className="hidden min-[1680px]:inline">
          {t("servers.configVersion", { version: server.config_version })}
        </span>
        {latency !== null ? (
          <>
            <span className="hidden min-[1680px]:inline">{" · "}</span>
            <span
              className="tnum"
              title={t("servers.detail.latencyHint")}
            >
              {t("servers.latencyValue", { ms: latency })}
            </span>
          </>
        ) : null}
      </span>
    </div>
  );
}

type DetailTone =
  | "default"
  | "primary"
  | "success"
  | "warning"
  | "destructive"
  | "muted";

function DetailRow({
  label,
  value,
  title,
  tone = "default",
}: {
  label: string;
  value: string;
  /** 悬停时展示的完整值（例如被截短的 Agent 实例 ID）。 */
  title?: string;
  tone?: DetailTone;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd
        title={title}
        className={cn(
          "text-right text-foreground",
          tone === "primary" && "text-primary",
          tone === "success" && "text-success dark:text-primary",
          tone === "warning" && "text-warning",
          tone === "destructive" && "text-destructive",
          tone === "muted" && "text-muted-foreground",
        )}
      >
        {value}
      </dd>
    </div>
  );
}

/**
 * 服务器详情里的「已限速节点数」。
 *
 * 放在 PopoverContent 内部：只有展开详情时才挂载并发起全局节点查询，
 * 避免每次进入 /servers 都多拉一份全量节点。接口失败时静默省略该行。
 */
function LimitedNodesRow({ serverId }: { serverId: string }) {
  const nodes = useAllNodes();
  if (!nodes.data) return null;

  const count = nodes.data.filter(
    (node) =>
      node.server_id === serverId && isSpeedLimited(node.bandwidth_kbps),
  ).length;

  return (
    <DetailRow
      label={t("nodes.limitedNodes")}
      value={String(count)}
      tone={count > 0 ? "default" : "muted"}
    />
  );
}

/** 服务器详情里的节点摘要：原“节点”导航页提供的节点数/启用状态/协议。 */
function ServerNodeSummaryRow({ server }: { server: Server }) {
  if (typeof server.node_count !== "number") return null;
  const summary = nodeSummary(server);
  const chips = protocolChips(server.node_protocols);
  const total =
    summary.total === 1
      ? t("nodes.index.nodeCountOne", { n: summary.total })
      : t("nodes.index.nodeCount", { n: summary.total });
  const text =
    summary.state === "empty"
      ? t("nodes.index.noNodes")
      : summary.state === "allEnabled"
        ? `${total} · ${t("nodes.index.allEnabled")}`
        : `${total} · ${
            summary.disabled === 1
              ? t("nodes.index.disabledCountOne", { n: summary.disabled })
              : t("nodes.index.disabledCount", { n: summary.disabled })
          }`;

  return (
    <div
      className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5 text-[13px]"
      data-server-node-summary
    >
      <div className="flex items-start justify-between gap-3">
        <span className="shrink-0 text-muted-foreground">
          {t("nodes.title")}
        </span>
        <span className="min-w-0 text-right text-foreground">{text}</span>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        {chips.protocols.map((protocol) => (
          <Badge
            key={protocol}
            variant="outline"
            className="h-5 border-border/70 px-1.5 font-mono text-[11px] font-normal tracking-wide text-muted-foreground"
          >
            {protocol}
          </Badge>
        ))}
        {chips.overflow > 0 ? (
          <span
            className="text-[11px] text-muted-foreground"
            aria-label={t("nodes.index.moreProtocols", { n: chips.overflow })}
          >
            {t("nodes.index.protocolOverflow", { n: chips.overflow })}
          </span>
        ) : null}
        <Link
          to={`/servers/${server.id}/nodes`}
          className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-sm text-[11px] font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {t("nodes.index.manage")}
          <ArrowRightIcon className="size-3" aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}

/** 服务器详情入口；所有宽度都显示（桌面端 xl 以上列已展开也保留详情）。 */
function ServerDetailsPopover({ server }: { server: Server }) {
  // Popover 以 role="dialog" 呈现；用可见标题作为可访问名称，读屏才知道这是哪台服务器。
  const titleId = useId();
  const state = xrayState(server);
  const percent = memoryPercent(server);
  const heartbeat = heartbeatInfo(server.health_at);
  const online = server.status === "online";
  const serviceDown = isServiceDown(server);
  const portLabel = portPolicyLabel(server);
  const internalAddress = server.internal_address?.trim() || null;
  const agentHostname = server.agent_hostname?.trim() || null;
  const agentInstanceId = server.agent_instance_id?.trim() || null;
  const showAgentIdentity = hasAgentIdentity(
    agentHostname,
    agentInstanceId,
  );

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("servers.detailsAria", { name: server.name })}
        >
          <InfoIcon className="icon-md" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={8}
        aria-labelledby={titleId}
        data-server-details-popover
        className="max-h-[var(--radix-popover-content-available-height)] w-[min(22rem,calc(100vw-1rem))] overflow-y-auto p-3.5"
      >
        <PopoverHeader>
          <PopoverTitle id={titleId} className="text-sm">
            {server.name}
          </PopoverTitle>
          <PopoverDescription className="truncate font-mono text-[13px]">
            {server.address}
          </PopoverDescription>
          {nicLabel(server.nic_name) ? (
            <div className="pt-1">
              <NicBadge server={server} />
            </div>
          ) : null}
        </PopoverHeader>
        <dl className="flex flex-col gap-2.5 text-[13px]">
          <DetailRow
            label={t("servers.agentVersion")}
            value={agentVersionLabel(server)}
            tone={server.agent_version ? "default" : "muted"}
          />
          {showAgentIdentity ? (
            <>
              <DetailRow
                label={t("servers.detail.agentHostname")}
                value={agentHostname ?? t("common.notReported")}
                tone={agentHostname ? "default" : "muted"}
              />
              <DetailRow
                label={t("servers.detail.agentInstance")}
                value={
                  shortAgentInstanceId(agentInstanceId) ??
                  t("common.notReported")
                }
                title={agentInstanceId ?? undefined}
                tone={agentInstanceId ? "default" : "muted"}
              />
            </>
          ) : null}
          {hasPendingAgentUpgrade(server) ? (
            <DetailRow
              label={t("servers.upgradeDialog.target")}
              value={targetVersionLabel(server)}
              tone="warning"
            />
          ) : null}
          {hasPendingAgentUpgrade(server) &&
          pendingAgentUpgradeError(server) ? (
            <DetailRow
              label={t("servers.agentUpgrade.lastFailedBadge")}
              value={summarizeAgentUpgradeError(
                pendingAgentUpgradeError(server),
                80,
              )}
              title={pendingAgentUpgradeError(server)}
              tone="destructive"
            />
          ) : null}
          <DetailRow
            label={t("servers.detail.configVersion")}
            value={`v${server.config_version}`}
          />
          <ServerNodeSummaryRow server={server} />
          {portLabel ? (
            <DetailRow
              label={t("servers.portPolicy.section")}
              value={portPolicyValue(server)}
            />
          ) : null}
          {internalAddress ? (
            <DetailRow
              label={t("servers.portPolicy.internalAddressDetail")}
              value={internalAddress}
            />
          ) : null}
          <DetailRow
            label={t("servers.detail.status")}
            value={
              serviceDown
                ? t("servers.statusServiceDown")
                : online
                  ? t("servers.statusOnline")
                  : t("servers.statusOffline")
            }
            tone={serviceDown ? "destructive" : online ? "success" : "muted"}
          />
          <DetailRow
            label="Xray"
            value={t(xrayMeta[state].labelKey)}
            tone={xrayMeta[state].tone}
          />
          <DetailRow
            label={t("servers.detail.load")}
            value={
              server.load1 === null
                ? t("common.notReported")
                : server.load1.toFixed(2)
            }
            tone={server.load1 === null ? "muted" : "default"}
          />
          <DetailRow
            label={t("servers.detail.latency")}
            value={
              server.latency_ms === null
                ? t("common.notReported")
                : t("servers.detail.latencyValue", { ms: server.latency_ms })
            }
            tone={server.latency_ms === null ? "muted" : "default"}
          />
          <DetailRow
            label={t("servers.detail.rate")}
            value={
              online
                ? (formatRatePairText(
                    server.net_rx_bps,
                    server.net_tx_bps,
                  ) ?? t("servers.detail.rateUnknown"))
                : t("servers.detail.rateOffline")
            }
            tone={
              online &&
              (server.net_rx_bps !== null || server.net_tx_bps !== null)
                ? "default"
                : "muted"
            }
          />
          <DetailRow
            label={t("servers.detail.memory")}
            value={
              percent === null
                ? t("common.notReported")
                : `${Math.round(percent)}% · ${formatBytes(server.mem_used)} / ${formatBytes(server.mem_total)}`
            }
            tone={percent === null ? "muted" : "default"}
          />
          <LimitedNodesRow serverId={server.id} />
          <DetailRow
            label={t("servers.detail.lastHeartbeat")}
            value={heartbeat.text}
            tone={heartbeat.stale ? "warning" : "default"}
          />
          <DetailRow
            label={t("servers.detail.lastSeen")}
            value={formatRelativeTime(server.last_seen_at)}
          />
        </dl>
        <ApplyStatusSection server={server} />
      </PopoverContent>
    </Popover>
  );
}

/** 表头复选框：三态，只对「已开启允许下发升级」的行生效。 */
function SelectAllCheckbox({
  state,
  disabled,
  onCheckedChange,
}: {
  state: BatchSelectionState;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex">
          <Checkbox
            checked={
              state === "all"
                ? true
                : state === "some"
                  ? "indeterminate"
                  : false
            }
            disabled={disabled}
            // 禁用时让 hover 落到外层 span，Tooltip 才能显示说明。
            className={disabled ? "pointer-events-none" : undefined}
            onCheckedChange={(checked) => onCheckedChange(checked === true)}
            aria-label={t("servers.batch.selectAllAria")}
          />
        </span>
      </TooltipTrigger>
      <TooltipContent>{t("servers.batch.selectAllHint")}</TooltipContent>
    </Tooltip>
  );
}

/**
 * 行内复选框。
 *
 * 未开启「允许下发升级」的行不可勾选：复选框禁用并置灰，
 * 外面套一层 Tooltip 解释原因（禁用元素本身收不到 hover，所以包在 span 上）。
 */
function ServerSelectCheckbox({
  server,
  checked,
  onCheckedChange,
}: {
  server: Server;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  if (!canSelectForBatchUpgrade(server)) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex cursor-not-allowed">
            <Checkbox
              checked={false}
              disabled
              className="pointer-events-none"
              aria-label={t("servers.batch.disabledHint")}
            />
          </span>
        </TooltipTrigger>
        <TooltipContent>{t("servers.batch.disabledHint")}</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <Checkbox
      checked={checked}
      onCheckedChange={(next) => onCheckedChange(next === true)}
      aria-label={t("servers.batch.selectAria", { name: server.name })}
    />
  );
}

function EmptyRow({ onCreate }: { onCreate: () => void }) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={COLUMN_COUNT} className="px-4 py-8">
        <EmptyState
          size="sm"
          icon={ServerOffIcon}
          title={t("servers.emptyTitle")}
          description={t("servers.emptyDesc")}
          action={
            <Button size="sm" onClick={onCreate}>
              <PlusIcon className="icon-md" />
              {t("servers.emptyAction")}
            </Button>
          }
        />
      </TableCell>
    </TableRow>
  );
}

function FilterEmptyRow({ onClear }: { onClear: () => void }) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={COLUMN_COUNT} className="px-4 py-8">
        <EmptyState
          size="sm"
          icon={ServerOffIcon}
          title={t("servers.filterEmptyTitle")}
          description={t("servers.filterEmptyDesc")}
          action={
            <Button variant="outline" size="sm" onClick={onClear}>
              {t("servers.filterEmptyClear")}
            </Button>
          }
        />
      </TableCell>
    </TableRow>
  );
}

function CountryEmptyRow({
  country,
  onClear,
}: {
  country: string;
  onClear: () => void;
}) {
  return (
    <TableRow className="hover:bg-transparent">
      <TableCell colSpan={COLUMN_COUNT} className="px-4 py-8">
        <EmptyState
          size="sm"
          icon={ServerOffIcon}
          title={t("servers.countryEmptyTitle")}
          description={t("servers.countryEmptyDesc", { country })}
          action={
            <Button variant="outline" size="sm" onClick={onClear}>
              {t("servers.countryEmptyClear")}
            </Button>
          }
        />
      </TableCell>
    </TableRow>
  );
}

export default function ServersPage() {
  const { locale, t } = useI18n();
  const isDesktop = useIsDesktop();
  const tableColumns = serverTableColumns(t);
  const applyWatch = useApplyPendingWatcher();
  const servers = useServers();
  const create = useCreateServer();
  const [searchParams, setSearchParams] = useSearchParams();
  const highlightParam = searchParams.get("highlight")?.trim() || null;
  // 「只看服务异常」与地区都写进 URL：刷新 / 分享链接后筛选状态还在，和分组
  // 下拉的组件态区分开。非法值（不是 exactly abnormal / 不是合法 ISO2）一律
  // 当未筛选。
  const onlyAbnormal = searchParams.get("only") === "abnormal";
  const countryFilter = resolveCountryFilter(searchParams.get("country"));
  // 概览 KPI 钻取带来的服务器范围（`?servers=id1,id2`）；旧书签没有该参数
  // 时保持完整列表。空串表示明确空选，不能回落到全部。
  const scopeParam = searchParams.get("servers");

  const [createOpen, setCreateOpen] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [created, setCreated] = useState<CreateServerResponse | null>(null);
  const createdInstallRunnable = created
    ? isRunnableInstallCommand(created.install_command)
    : false;
  const [editServerId, setEditServerId] = useState<string | null>(null);
  const [upgradeServerId, setUpgradeServerId] = useState<string | null>(null);
  const [cancelUpgradeServerId, setCancelUpgradeServerId] = useState<
    string | null
  >(null);
  const [historyServerId, setHistoryServerId] = useState<string | null>(null);
  const [commandsServerId, setCommandsServerId] = useState<string | null>(null);
  const [resetTokenServerId, setResetTokenServerId] = useState<string | null>(
    null,
  );
  const [deleteServerId, setDeleteServerId] = useState<string | null>(null);
  const [trendServerId, setTrendServerId] = useState<string | null>(null);
  // 抽屉的 open 与「哪台服务器」分开：关闭时只收起 Sheet，保留服务端数据
  // 与关闭动画；下一次从另一行打开时再替换 id。
  const [trendOpen, setTrendOpen] = useState(false);
  // 记录是哪一行「更多操作」按钮打开的，关闭后把焦点显式还给它。
  const trendReturnFocus = useRef<HTMLElement | null>(null);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [country, setCountry] = useState("");
  const [group, setGroup] = useState("");
  const [portStart, setPortStart] = useState("");
  const [portEnd, setPortEnd] = useState("");
  const [portAllow, setPortAllow] = useState<number[]>([]);
  // 费用与到期：可选公开展示字段；空 = 提交 null（不填写 / 清空）。
  // 新建表单默认全空：管理员没填过的周期不该被写进服务器。
  const [billing, setBilling] = useState<ServerBillingForm>(EMPTY_BILLING_FORM);
  const [billingErrors, setBillingErrors] = useState<BillingFieldErrors>({});
  // 编辑任何一格就清掉该格的旧错误：否则改完价格后，上一次提交留下的
  // 「请同时填写价格」会一直挂在那里，看起来像没改成功。
  const updateBilling = (next: ServerBillingForm) => {
    setBillingErrors((current) => {
      const remaining = { ...current };
      if (next.paidUntil !== billing.paidUntil) delete remaining.paid_until;
      if (next.price !== billing.price) delete remaining.price_cents;
      if (next.currency !== billing.currency) delete remaining.currency;
      if (next.cycleCount !== billing.cycleCount) {
        delete remaining.billing_cycle_count;
        // 「缺数量」错误在数量一改就该消失（包括补上或清空重来）。
        delete remaining.billing_cycle_unit;
      }
      if (next.cycleUnit !== billing.cycleUnit) {
        delete remaining.billing_cycle_unit;
        delete remaining.billing_cycle_count;
      }
      return remaining;
    });
    setBilling(next);
  };
  const [groupFilter, setGroupFilter] = useState(GROUP_FILTER_ALL);
  const [xrayMode, setXrayMode] = useState("external");
  const [copied, setCopied] = useState<"token" | "command" | null>(null);
  const [tokenCopied, setTokenCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // P5：批量升级的多选与弹窗状态。selection 可能短暂保留已失效的 id，
  // 渲染时统一用 selectedIds（已按当前可选集合过滤）作为唯一事实来源。
  const [selection, setSelection] = useState<string[]>([]);
  const [batchConfirm, setBatchConfirm] = useState<{
    serverIds: string[];
    version: string;
  } | null>(null);
  const [batchProgressOpen, setBatchProgressOpen] = useState(false);
  /** null = 打开「最近一次批次」；有值时直接看指定批次。 */
  const [batchProgressId, setBatchProgressId] = useState<string | null>(null);

  // 从链路拓扑跳转过来时，把目标服务器滚到视口中间并短暂高亮。
  // 只在参数变化后应用一次，避免 15 秒轮询刷新时反复滚动。
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [highlightFading, setHighlightFading] = useState(false);
  const highlightApplied = useRef<string | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightFadeTimer = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  useEffect(() => {
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
      if (highlightFadeTimer.current) clearTimeout(highlightFadeTimer.current);
    };
  }, []);

  const allItems = useMemo(() => servers.data ?? [], [servers.data]);
  const scopeIds = useMemo(
    () => parseServerIdsParam(scopeParam),
    [scopeParam],
  );
  const items = useMemo(() => {
    if (scopeIds === null) return allItems;
    const selected = new Set(scopeIds);
    return allItems.filter((server) => selected.has(server.id));
  }, [allItems, scopeIds]);
  const serverGroups = useMemo(() => groupServers(items), [items]);
  const groupOptions = useMemo(
    () => serverGroups.map((group) => group.name),
    [serverGroups],
  );
  // 分组在刷新后可能消失（被编辑或删除）：此时按「全部分组」渲染，
  // 不额外跑一轮 setState effect。
  const activeGroupFilter = useMemo(() => {
    if (groupFilter === GROUP_FILTER_ALL) return GROUP_FILTER_ALL;
    if (groupFilter === GROUP_FILTER_UNGROUPED) {
      return groupOptions.includes(null) ? groupFilter : GROUP_FILTER_ALL;
    }
    return groupOptions.includes(groupFilter)
      ? groupFilter
      : GROUP_FILTER_ALL;
  }, [groupFilter, groupOptions]);

  /**
   * 服务器表格页码（1-based）。只影响渲染，不发请求：`useServers` 仍一次
   * 取回全部服务器，筛选 / 选择 / 在线计数都在全量上算。
   *
   * 筛选键参与 state 对比：任一筛选变化（含浏览器前进后退改 URL）都在
   * render 期间把页码调回 1，避免 effect 里再触发一轮渲染。
   */
  const filterKey = `${activeGroupFilter}\u0000${countryFilter ?? ""}\u0000${onlyAbnormal ? "1" : "0"}\u0000${scopeParam === null ? "-" : `=${scopeParam}`}`;
  const [trackedFilterKey, setTrackedFilterKey] = useState(filterKey);
  const [page, setPage] = useState(1);
  const listTopRef = useRef<HTMLDivElement>(null);
  const pendingPageScroll = useRef(false);
  if (filterKey !== trackedFilterKey) {
    setTrackedFilterKey(filterKey);
    setPage(1);
  }

  /** 客户端翻页后滚回列表顶部，避免停在上一页底部。 */
  function changePage(next: number) {
    if (next === page) return;
    pendingPageScroll.current = true;
    setPage(next);
  }

  useEffect(() => {
    if (!pendingPageScroll.current) return;
    pendingPageScroll.current = false;
    listTopRef.current?.scrollIntoView({ block: "start" });
  }, [page]);

  // 分组 → 地区 → 只看服务异常，三个条件叠加；顺序与 URL 中的参数无关。
  // 异常数按「当前分组 + 地区」算：筛选按钮只在点了确实有结果时出现。
  const filterResult = useMemo(
    () =>
      applyServerListFilters(items, {
        group: activeGroupFilter,
        country: countryFilter,
        onlyAbnormal,
      }),
    [items, activeGroupFilter, countryFilter, onlyAbnormal],
  );
  const visibleItems = filterResult.items;
  // 客户端分页：只切页、不丢筛选后的全量（在线计数与批量选择都基于全量）。
  const pageInfo = pageSlice(visibleItems, page, SERVER_PAGE_SIZE);
  const pageItems = pageInfo.items;
  // 删除服务器 / 收窄筛选导致当前页越界时夹到最后一页。筛选变化的那次
  // render 由上面的 filterKey 复位，别让这里的夹取覆盖成旧页。
  if (filterKey === trackedFilterKey && page !== pageInfo.page) {
    setPage(pageInfo.page);
  }
  const abnormalActive = filterResult.abnormalActive;
  // 异常筛选口径：离线（或非在线）+ 在线但 Xray 停止；与概览 KPI 钻取一致。
  const abnormalCount = filterResult.abnormalCount;
  // 地区筛选保留空结果（与 only=abnormal 不同）：页面要显示「该地区没有服务器」。
  const countryEmpty =
    countryFilter !== null && filterResult.scopedCount === 0;
  const countryFilterLabel = countryFilter
    ? (countryDisplayName(countryFilter, locale) ?? countryFilter)
    : null;

  const eligibleIds = useMemo(() => selectableServerIds(items), [items]);
  // 列表刷新后可能有关掉「允许下发升级」的行：从这里起就丢掉失效 id，
  // 不复用 effect，避免多一轮渲染。
  const selectedIds = useMemo(
    () => pruneBatchSelection(selection, eligibleIds),
    [selection, eligibleIds],
  );
  // 表头「全选」只作用于当前页；已选中的其它页不会被清掉（页内明确说明）。
  const pageEligibleIds = selectableServerIds(pageItems);
  const selectAllState = batchSelectionState(selectedIds, pageEligibleIds);

  useEffect(() => {
    if (!highlightParam) {
      highlightApplied.current = null;
      return;
    }
    if (highlightApplied.current === highlightParam) return;
    if (!items.some((server) => server.id === highlightParam)) return;

    // 链路拓扑跳来的目标可能在别的页：先翻到它所在的页，滚动交给下面
    // 的 effect（等新页渲染完再滚，否则目标行还不存在）。
    const targetIndex = visibleItems.findIndex(
      (server) => server.id === highlightParam,
    );
    if (targetIndex >= 0) {
      setPage(Math.floor(targetIndex / SERVER_PAGE_SIZE) + 1);
    }

    highlightApplied.current = highlightParam;
    setHighlightId(highlightParam);
    setHighlightFading(false);

    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    if (highlightFadeTimer.current) clearTimeout(highlightFadeTimer.current);
    // 保持 2 秒，再用 500ms 把光环淡出。
    highlightTimer.current = setTimeout(() => {
      highlightTimer.current = null;
      setHighlightFading(true);
      highlightFadeTimer.current = setTimeout(() => {
        highlightFadeTimer.current = null;
        setHighlightId(null);
        setHighlightFading(false);
      }, 500);
    }, 2_000);
  }, [highlightParam, items, visibleItems]);

  useEffect(() => {
    if (highlightId === null) return;
    document
      .getElementById(`server-row-${highlightId}`)
      ?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [highlightId, pageInfo.page]);

  function handleSelectAll(checked: boolean) {
    setSelection(togglePageSelection(selectedIds, pageEligibleIds, checked));
  }

  function handleToggleServer(id: string) {
    setSelection(toggleBatchSelection(selectedIds, id));
  }

  function openBatchConfirm(version: string) {
    const serverIds = pruneBatchSelection(selectedIds, eligibleIds);
    if (serverIds.length === 0) return;
    setBatchConfirm({ serverIds, version });
  }

  function openLatestBatch() {
    setBatchProgressId(null);
    setBatchProgressOpen(true);
  }

  /**
   * 「只看服务异常」开关。
   *
   * 写 URL 而不是组件态：筛选后的列表可以直接刷新 / 分享 / 后退，
   * 也避免 15 秒轮询刷新时把筛选悄悄清掉。
   */
  function toggleAbnormalFilter() {
    const next = new URLSearchParams(searchParams);
    if (abnormalActive) next.delete("only");
    else next.set("only", "abnormal");
    setSearchParams(next, { replace: true });
  }

  /** 只清地区：分组与 only 保持原样，URL 可分享。 */
  function clearCountryFilter() {
    if (!searchParams.has("country")) return;
    const next = new URLSearchParams(searchParams);
    next.delete("country");
    setSearchParams(next, { replace: true });
  }

  /**
   * 切换分组时同步异常筛选：新分组没有异常就顺手把 only 去掉。
   *
   * 否则 URL 还写着 `only=abnormal`，但筛选按钮已经隐藏、列表却显示全部，
   * 刷新后状态也对不上。新分组仍有异常时保留筛选。
   */
  function handleGroupFilterChange(value: string) {
    setGroupFilter(value);
    if (!searchParams.has("only")) return;
    const scoped = applyServerListFilters(items, {
      group: value,
      country: countryFilter,
      onlyAbnormal: true,
    });
    if (scoped.abnormalCount > 0) return;
    const next = new URLSearchParams(searchParams);
    next.delete("only");
    setSearchParams(next, { replace: true });
  }

  /** 清空列表筛选：分组回到全部，URL 里的 only / country / 概览范围一并去掉。 */
  function clearAllFilters() {
    setGroupFilter(GROUP_FILTER_ALL);
    const next = new URLSearchParams(searchParams);
    next.delete("only");
    next.delete("country");
    next.delete("servers");
    setSearchParams(next, { replace: true });
  }

  /** 只清除概览 KPI 带来的服务器范围，保留分组 / 地区 / 异常筛选。 */
  function clearScopeFilter() {
    if (!searchParams.has("servers")) return;
    const next = new URLSearchParams(searchParams);
    next.delete("servers");
    setSearchParams(next, { replace: true });
  }

  const editServer = items.find((server) => server.id === editServerId) ?? null;
  const upgradeServer =
    items.find((server) => server.id === upgradeServerId) ?? null;
  const cancelUpgradeServer =
    items.find((server) => server.id === cancelUpgradeServerId) ?? null;
  const historyServer =
    items.find((server) => server.id === historyServerId) ?? null;
  const commandsServer =
    items.find((server) => server.id === commandsServerId) ?? null;
  const resetTokenServer =
    items.find((server) => server.id === resetTokenServerId) ?? null;
  const deleteServer =
    items.find((server) => server.id === deleteServerId) ?? null;
  const trendServer =
    items.find((server) => server.id === trendServerId) ?? null;
  const onlineCount = visibleItems.filter(
    (server) => server.status === "online",
  ).length;
  const showError = servers.isError && !servers.data;
  const isEmpty =
    servers.data !== undefined && !servers.isError && allItems.length === 0;
  const errorMessage = errorText(
    servers.error,
    t("servers.loadError"),
  );
  // 费用字段的错误已经落到对应输入框（行内），不再在表单底部重复一遍。
  const createBillingField = create.isError
    ? billingFieldForError(create.error)
    : null;
  const createError =
    create.isError && !createBillingField
      ? errorText(create.error, t("servers.createError"))
      : null;
  // 必填项与按钮禁用条件同源：缺哪个就列哪个，不写额外解释。
  const createMissingLabels = missingRequiredLabels([
    { label: t("servers.createDialog.name"), value: name },
    { label: t("servers.createDialog.address"), value: address },
  ]);
  const createDirty =
    name !== "" ||
    address !== "" ||
    country !== "" ||
    group !== "" ||
    portStart !== "" ||
    portEnd !== "" ||
    portAllow.length > 0 ||
    xrayMode !== "external" ||
    JSON.stringify(billing) !== JSON.stringify(EMPTY_BILLING_FORM);
  const createGuard = useUnsavedChangesGuard({
    open: createOpen,
    dirty: createDirty,
    pending: create.isPending,
    onOpenChange: handleCreateOpenChange,
  });
  const tokenGuard = useUnsavedChangesGuard({
    open: tokenOpen,
    dirty: Boolean(created) && !tokenCopied,
    onOpenChange: handleTokenOpenChange,
  });

  /**
   * 名称前的国家旗帜。
   *
   * 与探针页 / 详情页同一套：合法 ISO2 → emoji，国家名走 `Intl.DisplayNames`
   * 并放进 title / aria-label；未填写或非法代码直接不渲染（这里不像公开页
   * 那样补地球图标，列表里没有国家就是没有，避免每行多一个占位）。
   * 旗帜 `shrink-0`、名称 `min-w-0 truncate`，390 下长名称先省略而不是把
   * 旗帜或状态挤出卡片。
   */
  function renderServerFlag(server: Server) {
    const country = normalizeCountryCode(server.country_code);
    const flag = countryCodeToFlag(server.country_code);
    if (!country || !flag) return null;
    const title = t("publicStatus.server.countryTitle", {
      name: countryDisplayName(country, locale) ?? country,
      code: country,
    });

    return (
      <span
        data-slot="server-flag"
        data-country={country}
        role="img"
        aria-label={title}
        title={title}
        className="shrink-0 text-sm leading-none select-none"
      >
        <span aria-hidden="true">{flag}</span>
      </span>
    );
  }

  /**
   * 名称列：第一行只放名称，第二行把应用结果 + 分组 / 端口 / 网卡收成一条
   * 13px 弱化文字（`香港 · 端口 30000-31000 · eth0`）。
   *
   * 端口和网卡是配置信息，不该各占一行把行高撑到 82px；只有网卡无法校验
   * （未上报 / 已不在最新列表）才保留一个 warning 徽章提醒用户。
   *
   * 应用结果徽标不再和名称抢第一行：`Partially applied` / `Apply failed`
   * 这类长徽标曾把「曼谷-01」压成只剩一个字。徽标与 meta 同处第二行，
   * 名称获得完整 208px，徽标完整保留；meta 仍可截断并通过 title 读全文。
   */
  function renderServerName(server: Server) {
    const serviceDown = isServiceDown(server);
    const groupName = normalizeGroupName(server.group_name);
    const portLabel = portPolicyLabel(server);
    const apply = applySummary(server);
    const nicName = nicLabel(server.nic_name);
    const nicNeedsAttention =
      nicName !== null && nicState(server) !== "verified";

    const metaParts = [
      groupName,
      portLabel || null,
      nicNeedsAttention ? null : nicName,
    ].filter(Boolean) as string[];
    const metaText = metaParts.join(" · ");
    const metaTitle = [
      groupName,
      portLabel ? portPolicySummary(server) : null,
      nicName,
    ]
      .filter(Boolean)
      .join(" · ");

    return (
      // 名称单元格自身有固定宽度（w-52 / max-w-52），这里再收一道 overflow：
      // truncate 的 flex 子项必须各自 min-w-0 才能真的收缩，否则长分组名
      // （如「马来西亚 · 端口 …」）会画出单元格、压到地址列下面。
      <div className="flex min-w-0 items-center gap-2 overflow-hidden">
        <span
          aria-hidden="true"
          className={cn(
            "h-4 w-0.5 shrink-0 rounded-full",
            serviceDown ? "bg-destructive" : "bg-transparent",
          )}
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            {renderServerFlag(server)}
            <span
              data-slot="server-name"
              className="min-w-0 truncate font-medium"
              title={server.name}
            >
              {server.name}
            </span>
          </div>
          {metaText || nicNeedsAttention || apply ? (
            <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[13px] text-muted-foreground">
              {metaText ? (
                <span
                  data-slot="server-meta"
                  className="min-w-0 truncate"
                  title={metaTitle}
                >
                  {metaText}
                </span>
              ) : null}
              {nicNeedsAttention && nicName ? (
                <NicBadge server={server} compact className="shrink-0" />
              ) : null}
              {/* 应用结果与在线/离线分列：它在身份列，不占状态列。ok / null 不渲染。 */}
              <ApplyStatusBadge server={server} className="shrink-0" />
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  function renderServerMode(server: Server) {
    return (
      <>
        {xrayModeLabel(server.xray_mode)}
        {server.xray_mode === "embedded" ? (
          <span
            className="ml-1.5 rounded bg-warning/10 px-1.5 py-0.5 type-micro text-warning"
            title={t("servers.mode.deprecatedHint")}
          >
            {t("servers.mode.deprecated")}
          </span>
        ) : null}
      </>
    );
  }

  function renderServerLoad(server: Server) {
    return (
      <span
        className="font-mono text-[13px] tabular-nums"
        title={t("servers.loadTitle")}
      >
        {server.load1 === null ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          server.load1.toFixed(2)
        )}
      </span>
    );
  }

  function renderServerCheckbox(server: Server, selected: boolean) {
    return (
      <ServerSelectCheckbox
        server={server}
        checked={selected}
        onCheckedChange={() => handleToggleServer(server.id)}
      />
    );
  }

  function renderServerActions(server: Server) {
    return (
      // 三个 28px 图标按钮紧排（gap-0）：比 gap-1 省 8px，给 1440 英文
      // 列头下的整张表留出可靠余量。
      <div className="flex items-center gap-0">
        <ServerDetailsPopover server={server} />
        <Tooltip>
          <TooltipTrigger asChild>
            <Link
              to={`/servers/${server.id}/nodes`}
              aria-label={t("servers.manageNodesAria", { name: server.name })}
              className={buttonVariants({ variant: "ghost", size: "icon-sm" })}
            >
              <NetworkIcon className="icon-md" />
            </Link>
          </TooltipTrigger>
          <TooltipContent>{t("servers.nodes")}</TooltipContent>
        </Tooltip>
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <Button
                  data-slot="server-trend-trigger"
                  data-server-id={server.id}
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("servers.agentUpgrade.actionsAria", {
                    name: server.name,
                  })}
                  onPointerDown={(event) => {
                    trendReturnFocus.current = event.currentTarget;
                  }}
                  onClick={(event) => {
                    trendReturnFocus.current = event.currentTarget;
                  }}
                >
                  <MoreHorizontalIcon className="icon-md" />
                </Button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent>{t("common.moreActions")}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem
              data-slot="server-trend-open"
              onSelect={() => {
                setTrendServerId(server.id);
                setTrendOpen(true);
              }}
            >
              <TrendingUpIcon className="icon-sm" />
              {t("servers.trend.action")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={!server.allow_agent_upgrade}
              title={
                server.allow_agent_upgrade
                  ? t("servers.agentUpgrade.action")
                  : t("servers.agentUpgrade.disabledHint")
              }
              onSelect={() => setUpgradeServerId(server.id)}
            >
              <ArrowUpCircleIcon className="icon-sm" />
              {t("servers.agentUpgrade.action")}
            </DropdownMenuItem>
            {hasPendingAgentUpgrade(server) ? (
              <DropdownMenuItem
                data-slot="server-upgrade-cancel"
                onSelect={() => setCancelUpgradeServerId(server.id)}
              >
                <Undo2Icon className="icon-sm" />
                {t("servers.agentUpgrade.cancel")}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild>
              <Link
                to={`/servers/${server.id}/outbounds`}
                aria-label={t("servers.manageOutboundsAria", {
                  name: server.name,
                })}
              >
                <WaypointsIcon className="icon-sm" />
                {t("servers.outbounds")}
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link
                to={`/servers/${server.id}/forwards`}
                aria-label={t("forwards.manageAria", {
                  name: server.name,
                })}
              >
                <ArrowRightLeftIcon className="icon-sm" />
                {t("forwards.menuLabel")}
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link to="/chains" aria-label={t("servers.openChainsAria")}>
                <WorkflowIcon className="icon-sm" />
                {t("servers.chains")}
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setHistoryServerId(server.id)}>
              <HistoryIcon className="icon-sm" />
              {t("servers.agentUpgrade.history")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setCommandsServerId(server.id)}>
              <TerminalIcon className="icon-sm" />
              {t("servers.commands.action")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setResetTokenServerId(server.id)}>
              <RotateCcwIcon className="icon-sm" />
              {t("servers.tokenReset.action")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setEditServerId(server.id)}>
              <PencilIcon className="icon-sm" />
              {t("servers.agentUpgrade.edit")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => setDeleteServerId(server.id)}
            >
              <Trash2Icon className="icon-sm" />
              {t("servers.deleteDialog.action")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  }

  function renderRow(server: Server) {
    const serviceDown = isServiceDown(server);
    const selected = selectedIds.includes(server.id);
    const highlighted = highlightId === server.id;

    return (
      <TableRow
        key={server.id}
        id={`server-row-${server.id}`}
        data-state={selected ? "selected" : undefined}
        className={cn(
          // 服务器行固定 64px：名称 + 一条 13px 配置/分组信息，两层就够。
          "h-16",
          serviceDown && "bg-destructive/5 hover:bg-destructive/10",
          highlighted &&
            "ring-1 ring-inset transition-[box-shadow] duration-500",
          highlighted &&
            (highlightFading ? "ring-primary/0" : "ring-primary/40"),
        )}
        style={
          serviceDown
            ? {
                "--pw-sticky-bg":
                  "color-mix(in oklab, var(--destructive) 5%, var(--card))",
              } as CSSProperties
            : undefined
        }
      >
        <TableCell
          sticky="left"
          className={cn(
            // min-w-10 把复选框列钉死在 40px：sticky 名称列用 left-10 紧随其后，
            // 列宽一旦被 auto layout 压到 24px，名称列就会右移 16px 盖住地址列。
            "w-10 min-w-10 px-2",
            highlighted && "border-l border-primary/40",
          )}
        >
          {renderServerCheckbox(server, selected)}
        </TableCell>
        <TableCell
          sticky="left"
          stickyShadow
          className="pw-sticky-name left-10 w-52 max-w-52 px-2"
        >
          {renderServerName(server)}
        </TableCell>
        <TableCell
          className="hidden min-w-40 px-2 font-mono text-[13px] text-muted-foreground lg:table-cell"
          title={server.address}
        >
          {server.address}
        </TableCell>
        <TableCell className="hidden px-2 text-[13px] text-muted-foreground min-[1680px]:table-cell">
          {renderServerMode(server)}
        </TableCell>
        <TableCell className="px-2">
          <StatusBadge server={server} />
        </TableCell>
        <TableCell className="px-2">
          <XrayStatus server={server} />
        </TableCell>
        <TableCell className="hidden px-2 text-[13px] text-muted-foreground min-[1440px]:table-cell">
          <HeartbeatText healthAt={server.health_at} />
        </TableCell>
        <TableCell className="hidden px-2 min-[1440px]:table-cell">
          <VersionCell server={server} />
        </TableCell>
        <TableCell className="hidden px-2 text-left xl:table-cell">
          <LoadMemoryCell server={server} />
        </TableCell>
        <TableCell className="hidden whitespace-nowrap px-2 text-left xl:table-cell">
          <RateCell server={server} layout="stacked" />
        </TableCell>
        <TableCell
          sticky="right"
          stickyShadow
          className={cn(
            "pl-0.5 pr-1.5",
            highlighted && "border-r border-primary/40",
          )}
        >
          {renderServerActions(server)}
        </TableCell>
      </TableRow>
    );
  }

  function renderCard(server: Server) {
    const serviceDown = isServiceDown(server);
    const selected = selectedIds.includes(server.id);
    const highlighted = highlightId === server.id;
    const groupName = normalizeGroupName(server.group_name);
    const portLabel = portPolicyLabel(server);
    const portSummary = portPolicySummary(server);
    const internalAddress = server.internal_address?.trim() || null;

    return (
      <div key={server.id} id={`server-row-${server.id}`}>
        <MobileDataCard
          title={
            <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
              {renderServerFlag(server)}
              <span
                data-slot="server-name"
                className="min-w-0 truncate"
                title={server.name}
              >
                {server.name}
              </span>
            </span>
          }
          subtitle={groupName || undefined}
          subtitleMono={false}
          className={cn(
            serviceDown && "ring-destructive/30",
            highlighted &&
              "ring-1 ring-primary/40 transition-[box-shadow] duration-500",
            highlighted && highlightFading && "ring-primary/0",
          )}
          badge={
            <span className="flex items-center gap-1.5">
              {renderServerCheckbox(server, selected)}
              <StatusBadge server={server} compact />
            </span>
          }
          actions={renderServerActions(server)}
          fields={[
            ...(applySummary(server)
              ? [
                  {
                    label: t("servers.apply.title"),
                    value: <ApplyStatusBadge server={server} />,
                  },
                ]
              : []),
            {
              label: t("common.address"),
              value: (
                <span className="inline-flex min-w-0 max-w-full items-center justify-end gap-1">
                  <span
                    className="min-w-0 truncate font-mono"
                    title={server.address}
                  >
                    {server.address}
                  </span>
                  <CopyButton
                    value={server.address}
                    label={server.address}
                    iconOnly
                    className="shrink-0"
                  />
                </span>
              ),
            },
            {
              label: t("servers.detail.load"),
              value: renderServerLoad(server),
            },
            {
              label: t("servers.detail.memory"),
              value: <MemoryCell server={server} />,
            },
            {
              label: t("servers.detail.rate"),
              value: <RateCell server={server} />,
            },
          ]}
          moreFields={[
            ...(portLabel
              ? [
                  {
                    label: t("servers.portPolicy.section"),
                    value: (
                      <span
                        title={portSummary}
                        className="inline-block max-w-40 truncate align-bottom text-muted-foreground"
                      >
                        {portPolicyValue(server)}
                      </span>
                    ),
                  },
                ]
              : []),
            ...(internalAddress
              ? [
                  {
                    label: t("servers.portPolicy.internalAddressDetail"),
                    value: (
                      <span className="inline-block max-w-40 truncate align-bottom font-mono text-muted-foreground">
                        {internalAddress}
                      </span>
                    ),
                  },
                ]
              : []),
            ...(nicLabel(server.nic_name)
              ? [
                  {
                    label: t("servers.nic.field"),
                    value: <NicBadge server={server} compact />,
                  },
                ]
              : []),
            {
              label: t("servers.mode.column"),
              value: renderServerMode(server),
            },
            {
              label: "Xray",
              value: <XrayStatus server={server} />,
            },
            {
              label: t("servers.detail.lastHeartbeat"),
              value: <HeartbeatText healthAt={server.health_at} />,
            },
            {
              label: t("servers.agentVersion"),
              value: <VersionCell server={server} />,
            },
          ]}
        />
      </div>
    );
  }


  function openCreateDialog() {
    create.reset();
    setBilling(EMPTY_BILLING_FORM);
    setBillingErrors({});
    setCreateOpen(true);
  }

  function handleCreateOpenChange(open: boolean) {
    setCreateOpen(open);
    if (!open) {
      create.reset();
      // 用户确认放弃 / 取消后清空草稿：重新打开「添加服务器」时不应残留
      // 上一次已放弃的输入（成功创建后的重置在 onSuccess 里已经做）。
      setName("");
      setAddress("");
      setCountry("");
      setGroup("");
      setPortStart("");
      setPortEnd("");
      setPortAllow([]);
      setXrayMode("external");
      setBilling(EMPTY_BILLING_FORM);
      setBillingErrors({});
    }
  }

  function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (create.isPending || !name.trim() || !address.trim()) return;

    const normalizedCountry = country.trim().toUpperCase();
    if (normalizedCountry && !isCountryCode(normalizedCountry)) {
      toast.error(t("servers.countryInvalid"));
      return;
    }

    const portRange = parsePortRangeInput(portStart, portEnd);
    if (!portRange) {
      toast.error(t("servers.portPolicy.rangeInvalid"));
      return;
    }

    // 费用字段前端先校验：错误只落在字段下方，不弹 toast、不发请求。
    const nextBillingErrors = validateBillingForm(billing);
    if (Object.keys(nextBillingErrors).length > 0) {
      setBillingErrors(translateBillingErrors(nextBillingErrors, t));
      return;
    }
    setBillingErrors({});

    create.mutate(
      {
        name: name.trim(),
        address: address.trim(),
        xray_mode: xrayMode,
        country_code: normalizedCountry,
        group_name: normalizeGroupName(group) ?? undefined,
        port_start: portRange.start,
        port_end: portRange.end,
        port_allow: portAllow,
        // 四个字段始终显式提交：空 = null，创建即「不填写」。
        ...billingPayload(billing),
      },
      {
        onSuccess: (data) => {
          setCreateOpen(false);
          setName("");
          setAddress("");
          setCountry("");
          setGroup("");
          setPortStart("");
          setPortEnd("");
          setPortAllow([]);
          setBilling(EMPTY_BILLING_FORM);
          setBillingErrors({});
          setCreated(data);
          setTokenCopied(false);
          setTokenOpen(true);
          toast.success(t("servers.createdToast", { name: data.server.name }));
        },
        onError: (error) => {
          // 后端权威校验失败时，把错误码映射回对应字段的行内错误。
          const field = billingFieldForError(error);
          if (field) {
            setBillingErrors({
              [field]: errorText(error, t("servers.createError")),
            });
            return;
          }
          toast.error(errorText(error, t("servers.createError")));
        },
      },
    );
  }

  function handleTokenOpenChange(open: boolean) {
    setTokenOpen(open);
    if (!open) setCopied(null);
  }

  async function handleCopy(
    field: "token" | "command",
    text: string,
    label: string,
  ) {
    const ok = await copyText(text);
    if (!ok) {
      toast.error(t("servers.tokenDialog.copyFailed", { label }));
      return;
    }

    setCopied(field);
    if (created) setTokenCopied(true);
    toast.success(t("servers.tokenDialog.copiedLabel", { label }));
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(null), 1_500);
  }

  // TooltipProvider 放在这个页面里而不是 main.tsx：整套 Radix Tooltip + floating-ui
  // 只被本页用到，挂在应用根部会把 ~47kB 顶进首屏入口 chunk。
  return (
    <TooltipProvider delayDuration={200}>
    <div className="animate-enter space-y-6">
      <PageHeader
        title={t("servers.title")}
        actions={
          isEmpty ? undefined : (
            <Button onClick={openCreateDialog}>
              <PlusIcon className="icon-md" />
              {t("servers.add")}
            </Button>
          )
        }
      />

      <ApplyPendingNotice watcher={applyWatch} />

      <Card ref={listTopRef} className="gap-0 overflow-hidden">
        <CardHeader className="border-b border-border">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <CardTitle className="flex items-center gap-2 text-sm font-medium">
                {t("servers.list")}
                {servers.data ? (
                  <Badge
                    variant="secondary"
                    className="font-mono type-micro font-normal text-muted-foreground"
                  >
                    {t("servers.onlineCount", {
                      online: onlineCount,
                      total: visibleItems.length,
                    })}
                  </Badge>
                ) : null}
              </CardTitle>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="text-muted-foreground"
                    aria-label={t("servers.aboutAria")}
                  >
                    <InfoIcon className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent className="max-w-72">
                  {t("servers.descMore")}
                </TooltipContent>
              </Tooltip>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {countryFilter && countryFilterLabel ? (
                <Button
                  variant="secondary"
                  size="sm"
                  data-slot="server-country-filter"
                  data-country={countryFilter}
                  onClick={clearCountryFilter}
                  title={t("servers.countryFilterClear", {
                    country: countryFilterLabel,
                  })}
                  aria-label={t("servers.countryFilterClear", {
                    country: countryFilterLabel,
                  })}
                  className="gap-1.5 font-normal"
                >
                  <span aria-hidden="true">
                    {countryCodeToFlag(countryFilter)}
                  </span>
                  {t("servers.countryFilterChip", { country: countryFilter })}
                  <XIcon className="size-3" aria-hidden="true" />
                </Button>
              ) : null}
              {/*
                加载中也把筛选区画出来（禁用），避免骨架 → 数据两套结构来回跳。
                没有任何分组时才真正隐藏。
              */}
              {servers.isPending ? (
                <Select value={GROUP_FILTER_ALL} disabled>
                  <SelectTrigger
                    className="h-8 w-36 text-xs"
                    aria-label={t("servers.groupFilterAria")}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={GROUP_FILTER_ALL}>
                      {t("servers.groupFilterAll")}
                    </SelectItem>
                  </SelectContent>
                </Select>
              ) : servers.data &&
                serverGroups.some((group) => group.name !== null) ? (
                <Select
                  value={activeGroupFilter}
                  onValueChange={handleGroupFilterChange}
                >
                  <SelectTrigger
                    className="h-8 w-36 text-xs"
                    aria-label={t("servers.groupFilterAria")}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={GROUP_FILTER_ALL}>
                      {t("servers.groupFilterAll")}
                    </SelectItem>
                    {serverGroups.map((group) =>
                      group.name === null ? (
                        <SelectItem
                          key={GROUP_FILTER_UNGROUPED}
                          value={GROUP_FILTER_UNGROUPED}
                        >
                          {t("servers.groupFilterUnassigned")}
                        </SelectItem>
                      ) : (
                        <SelectItem key={group.name} value={group.name}>
                          {group.name}
                        </SelectItem>
                      ),
                    )}
                  </SelectContent>
                </Select>
              ) : null}
              {scopeParam !== null ? (
                <Button
                  variant="outline"
                  size="sm"
                  data-slot="server-scope-filter"
                  aria-label={t("servers.scopeFilterClear")}
                  title={t("servers.scopeFilterClear")}
                  onClick={clearScopeFilter}
                  className="gap-1 font-normal"
                >
                  <XIcon className="size-3" aria-hidden="true" />
                  {t("servers.scopeFilter", { n: items.length })}
                </Button>
              ) : null}
              {abnormalCount > 0 ? (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-pressed={abnormalActive}
                  data-slot="server-abnormal-filter"
                  data-active={abnormalActive ? "true" : undefined}
                  aria-label={
                    abnormalActive
                      ? t("servers.filterAbnormalOff")
                      : t("servers.filterAbnormalOn")
                  }
                  title={
                    abnormalActive
                      ? t("servers.filterAbnormalOff")
                      : t("servers.filterAbnormalOn")
                  }
                  onClick={toggleAbnormalFilter}
                  className={cn(
                    "gap-1 font-normal text-destructive transition-colors duration-150",
                    abnormalActive
                      ? // 选中态由 index.css 的 [data-active] 规则兜底：
                        // ghost 按钮自带的 hover 背景优先级更高，纯 class 会被盖掉。
                        "ring-1 ring-destructive/60"
                      : "bg-destructive/10 hover:bg-destructive/15",
                  )}
                >
                  {abnormalActive ? (
                    <CheckIcon className="size-3" aria-hidden="true" />
                  ) : (
                    <TriangleAlertIcon className="size-3" aria-hidden="true" />
                  )}
                  {t("servers.abnormalFilter", { n: abnormalCount })}
                </Button>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                onClick={openLatestBatch}
                title={t("servers.batch.progressAction")}
              >
                <HistoryIcon className="icon-sm" />
                {t("servers.batch.progressAction")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void servers.refetch()}
                disabled={servers.isFetching}
              >
                <RefreshCwIcon
                  className={cn(
                    "icon-md",
                    servers.isFetching && "animate-spin",
                  )}
                />
                {t("common.refresh")}
              </Button>
            </div>
          </div>
        </CardHeader>

        {selectedIds.length > 0 ? (
          <AgentBatchUpgradeBar
            selectedCount={selectedIds.length}
            onStart={openBatchConfirm}
            onClear={() => setSelection([])}
          />
        ) : null}

        <CardContent className="p-0" aria-busy={servers.isPending}>
          {servers.isPending && isDesktop ? (
            <SkeletonTable
              rows={5}
              columns={tableColumns.map((column) => ({
                className: column.skeletonClassName,
                widthClassName: column.skeletonWidth,
              }))}
              tableClassName="min-w-0 min-[1440px]:min-w-[1100px]"
            />
          ) : null}
          {servers.isPending && !isDesktop ? (
            <div className="space-y-3 p-3">
              {Array.from({ length: 3 }).map((_, index) => (
                <SkeletonCard key={index} lines={6} />
              ))}
            </div>
          ) : null}
          {isDesktop ? (
          <div className={cn(servers.isPending && "hidden")}>
          <Table className="min-w-0 min-[1440px]:min-w-[1100px]">
            <TableCaption className="sr-only">{t("servers.tableCaption")}</TableCaption>
            <TableHeader className="bg-muted/30">
              <TableRow>
                {tableColumns.map((column) =>
                  column.key === "select" ? (
                    <TableHead
                      key={column.key}
                      sticky={column.sticky}
                      stickyShadow={column.stickyShadow}
                      className={cn(HEAD_CLASS, column.headClassName)}
                    >
                      <SelectAllCheckbox
                        state={selectAllState}
                        disabled={eligibleIds.length === 0}
                        onCheckedChange={handleSelectAll}
                      />
                    </TableHead>
                  ) : (
                    <TableHead
                      key={column.key}
                      sticky={column.sticky}
                      stickyShadow={column.stickyShadow}
                      title={column.title}
                      className={cn(HEAD_CLASS, column.headClassName)}
                    >
                      {column.label}
                    </TableHead>
                  ),
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {showError ? (
                <ListErrorRow
                  colSpan={COLUMN_COUNT}
                  title={t("servers.loadFailed")}
                  message={errorMessage}
                  retrying={servers.isFetching}
                  onRetry={() => void servers.refetch()}
                />
              ) : items.length === 0 ? (
                <EmptyRow onCreate={openCreateDialog} />
              ) : countryEmpty ? (
                <CountryEmptyRow
                  country={countryFilterLabel ?? countryFilter ?? ""}
                  onClear={clearCountryFilter}
                />
              ) : visibleItems.length === 0 ? (
                <FilterEmptyRow onClear={clearAllFilters} />
              ) : (
                pageItems.map(renderRow)
              )}
            </TableBody>
          </Table>
          </div>
          ) : null}

          {!servers.isPending && !isDesktop ? (
            <div className="space-y-3 p-3">
              {showError ? (
                <Card size="sm" className="py-0">
                  <ListError
                    title={t("servers.loadFailed")}
                    message={errorMessage}
                    retrying={servers.isFetching}
                    onRetry={() => void servers.refetch()}
                  />
                </Card>
              ) : items.length === 0 ? (
                <EmptyState
                  size="sm"
                  icon={ServerOffIcon}
                  title={t("servers.emptyTitle")}
                  description={t("servers.emptyDesc")}
                  action={
                    <Button size="sm" onClick={openCreateDialog}>
                      <PlusIcon className="icon-md" />
                      {t("servers.emptyAction")}
                    </Button>
                  }
                />
              ) : countryEmpty ? (
                <EmptyState
                  size="sm"
                  icon={ServerOffIcon}
                  title={t("servers.countryEmptyTitle")}
                  description={t("servers.countryEmptyDesc", {
                    country: countryFilterLabel ?? countryFilter ?? "",
                  })}
                  action={
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={clearCountryFilter}
                    >
                      {t("servers.countryEmptyClear")}
                    </Button>
                  }
                />
              ) : visibleItems.length === 0 ? (
                <EmptyState
                  size="sm"
                  icon={ServerOffIcon}
                  title={t("servers.filterEmptyTitle")}
                  description={t("servers.filterEmptyDesc")}
                  action={
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={clearAllFilters}
                    >
                      {t("servers.filterEmptyClear")}
                    </Button>
                  }
                />
              ) : (
                pageItems.map(renderCard)
              )}
            </div>
          ) : null}

          {(!showError &&
            !countryEmpty &&
            visibleItems.length > 0 &&
            pageInfo.pages > 1) ? (
            <div
              data-slot="server-list-pagination"
              className="border-t border-border px-4 py-2.5"
            >
              <ListPagination
                page={pageInfo.page}
                pages={pageInfo.pages}
                summary={t("servers.pagination.range", {
                  from: pageInfo.from,
                  to: pageInfo.to,
                  total: pageInfo.total,
                })}
                ariaLabel={t("servers.pagination.aria")}
                onPageChange={changePage}
              />
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Dialog open={createOpen} onOpenChange={createGuard.handleOpenChange}>
        <DialogContent className="flex max-h-[88vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
          <DialogHeader className="border-b border-border px-4 py-4 pr-12 sm:px-6">
            <DialogTitle>{t("servers.createDialog.title")}</DialogTitle>
            <DialogDescription>
              {t("servers.createDialog.desc")}
            </DialogDescription>
          </DialogHeader>

          <form
            id="create-server-form"
            className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-6"
            onSubmit={handleCreate}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                label={t("servers.createDialog.name")}
                htmlFor="server-name"
                required
              >
                <Input
                  id="server-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="hk-1"
                  autoComplete="off"
                  required
                  disabled={create.isPending}
                />
              </FormField>

              <FormField label={t("servers.group")} htmlFor="server-group">
                <Input
                  id="server-group"
                  value={group}
                  onChange={(event) => setGroup(event.target.value)}
                  placeholder={t("servers.groupPlaceholder")}
                  maxLength={GROUP_NAME_MAX_LENGTH}
                  autoComplete="off"
                  disabled={create.isPending}
                />
              </FormField>
            </div>

            <FormField
              label={t("servers.createDialog.address")}
              htmlFor="server-address"
              required
            >
              <Input
                id="server-address"
                value={address}
                onChange={(event) => setAddress(event.target.value)}
                placeholder={t("servers.createDialog.addressPlaceholder")}
                autoComplete="off"
                required
                disabled={create.isPending}
              />
            </FormField>

            {/* 新服务器还没有上报过网卡：先占位并禁用，连入一次后即可编辑。 */}
            <NicField
              id="server-create-nic"
              value={null}
              interfaces={[]}
              state={nicState({})}
              onChange={() => undefined}
            />

            <PortPolicyFields
              idPrefix="server-create-port"
              start={portStart}
              end={portEnd}
              allow={portAllow}
              onStartChange={setPortStart}
              onEndChange={setPortEnd}
              onAllowChange={setPortAllow}
              disabled={create.isPending}
            />

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="server-country">{t("servers.country")}</Label>
                <CountrySelect
                  value={country}
                  onChange={setCountry}
                  disabled={create.isPending}
                />
                <p className="text-xs text-muted-foreground">
                  {t("servers.countryHint")}
                </p>
              </div>

              <div className="space-y-2">
                <Label htmlFor="server-mode">
                  {t("servers.createDialog.mode")}
                </Label>
                <Select
                  value={xrayMode}
                  onValueChange={setXrayMode}
                  disabled={create.isPending}
                >
                  <SelectTrigger id="server-mode" className="w-full">
                    <SelectValue placeholder={t("servers.mode.placeholder")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="external">
                      {t("servers.mode.externalOption")}
                    </SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {t("servers.mode.hint")}
                </p>
              </div>
            </div>

            <BillingFields
              idPrefix="server-create-billing"
              value={billing}
              onChange={updateBilling}
              errors={billingErrors}
              disabled={create.isPending}
            />

            {createError ? (
              <p
                role="alert"
                aria-live="polite"
                className="text-xs text-destructive"
              >
                {createError}
              </p>
            ) : null}
          </form>

          <DialogFooter className="mx-0 mb-0 rounded-none border-border px-4 py-3 sm:px-6">
            {createMissingLabels.length > 0 && !create.isPending ? (
              <p className="mr-auto text-xs text-muted-foreground">
                {t("form.missingFields", {
                  fields: createMissingLabels.join(" · "),
                })}
              </p>
            ) : null}
            <Button
              variant="outline"
              onClick={() => createGuard.handleOpenChange(false)}
              disabled={create.isPending}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              form="create-server-form"
              disabled={
                create.isPending || createMissingLabels.length > 0
              }
            >
              {create.isPending ? (
                <Loader2Icon className="animate-spin" />
              ) : null}
              {create.isPending
                ? t("servers.createDialog.submitting")
                : t("servers.createDialog.submit")}
            </Button>
          </DialogFooter>
        </DialogContent>
        <UnsavedChangesAlert
          open={createGuard.confirmOpen}
          onOpenChange={createGuard.setConfirmOpen}
          onDiscard={createGuard.discard}
        />
      </Dialog>

      <Dialog open={tokenOpen} onOpenChange={tokenGuard.handleOpenChange}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <KeyRoundIcon className="icon-md text-primary" />
              {t("servers.tokenDialog.title")}
            </DialogTitle>
            <DialogDescription>
              {created
                ? t("servers.tokenDialog.desc", { name: created.server.name })
                : t("servers.tokenDialog.descNoName")}
            </DialogDescription>
          </DialogHeader>

          {created ? (
            <div className="space-y-4">
              <div className="rounded-lg border border-border bg-muted/30 p-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs text-muted-foreground">
                    {t("servers.tokenDialog.token")}
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      void handleCopy("token", created.token, "Token")
                    }
                  >
                    {copied === "token" ? (
                      <CheckIcon className="text-primary" />
                    ) : (
                      <CopyIcon />
                    )}
                    {copied === "token" ? t("common.copied") : t("common.copy")}
                  </Button>
                </div>
                <code className="mt-2 block font-mono text-xs break-all">
                  {created.token}
                </code>
              </div>

              {createdInstallRunnable ? (
                <div className="space-y-2" data-slot="token-install-command">
                  <div className="flex items-center justify-between gap-3">
                    <Label>{t("servers.tokenDialog.installCommand")}</Label>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        void handleCopy(
                          "command",
                          created.install_command,
                          t("servers.tokenDialog.installCommand"),
                        )
                      }
                    >
                      {copied === "command" ? (
                        <CheckIcon className="text-primary" />
                      ) : (
                        <CopyIcon />
                      )}
                      {copied === "command"
                        ? t("common.copied")
                        : t("common.copy")}
                    </Button>
                  </div>
                  <pre className="max-h-40 overflow-auto rounded-lg border border-border bg-muted/30 p-3 font-mono text-xs leading-normal break-words whitespace-pre-wrap">
                    {created.install_command}
                  </pre>
                </div>
              ) : (
                <div
                  data-slot="token-install-unavailable"
                  role="status"
                  className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs leading-relaxed text-warning"
                >
                  <TriangleAlertIcon className="mt-0.5 icon-sm shrink-0" />
                  <div className="min-w-0 space-y-1">
                    <p className="font-medium">
                      {t("servers.tokenDialog.installUnavailable")}
                    </p>
                    <p className="break-words text-muted-foreground">
                      {created.install_command}
                    </p>
                  </div>
                </div>
              )}

              {created.install_warning ? (
                <div
                  data-slot="token-loopback-warning"
                  role="status"
                  className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs leading-relaxed text-warning"
                >
                  <TriangleAlertIcon className="mt-0.5 icon-sm shrink-0" />
                  <p className="break-words text-muted-foreground">
                    {created.install_warning}
                  </p>
                </div>
              ) : null}

              <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
                <TriangleAlertIcon className="mt-0.5 icon-sm shrink-0" />
                <p>
                  {t("servers.tokenDialog.rootWarning")}
                </p>
              </div>
            </div>
          ) : null}

          <DialogFooter>
            {createdInstallRunnable ? (
              <Button
                variant="outline"
                onClick={() => {
                  if (created) {
                    void handleCopy(
                      "command",
                      created.install_command,
                      t("servers.tokenDialog.installCommand"),
                    );
                  }
                }}
              >
                <CopyIcon className="icon-md" />
                {t("servers.tokenDialog.copyCommand")}
              </Button>
            ) : null}
            <Button onClick={() => handleTokenOpenChange(false)}>
              {t("servers.tokenDialog.saved")}
            </Button>
          </DialogFooter>
        </DialogContent>
        <UnsavedChangesAlert
          open={tokenGuard.confirmOpen}
          onOpenChange={tokenGuard.setConfirmOpen}
          onDiscard={tokenGuard.discard}
          title={t("servers.tokenDialog.closeTitle")}
          description={t("servers.tokenDialog.closeDesc")}
          confirmLabel={t("servers.tokenDialog.closeConfirm")}
          cancelLabel={t("servers.tokenDialog.closeKeep")}
        />
      </Dialog>

      {editServer ? (
        <ServerEditDialog
          open
          server={editServer}
          onOpenChange={(open) => {
            if (!open) setEditServerId(null);
          }}
        />
      ) : null}

      {upgradeServer ? (
        <AgentUpgradeDialog
          open
          server={upgradeServer}
          onOpenChange={(open) => {
            if (!open) setUpgradeServerId(null);
          }}
        />
      ) : null}

      {cancelUpgradeServer ? (
        <AgentUpgradeCancelDialog
          open
          server={cancelUpgradeServer}
          onOpenChange={(open) => {
            if (!open) setCancelUpgradeServerId(null);
          }}
        />
      ) : null}

      {historyServer ? (
        <AgentUpgradeHistoryDialog
          open
          server={historyServer}
          onOpenChange={(open) => {
            if (!open) setHistoryServerId(null);
          }}
        />
      ) : null}

      {commandsServer ? (
        <ServerCommandsDialog
          open
          server={commandsServer}
          onOpenChange={(open) => {
            if (!open) setCommandsServerId(null);
          }}
          onResetToken={() => {
            // 没有 install_command 的服务器：直接切到重置令牌弹窗，由主控
            // 返回新的真命令；不在这里伪造命令文本。
            setCommandsServerId(null);
            setResetTokenServerId(commandsServer.id);
          }}
        />
      ) : null}

      {resetTokenServer ? (
        <ServerTokenResetDialog
          open
          server={resetTokenServer}
          onOpenChange={(open) => {
            if (!open) setResetTokenServerId(null);
          }}
        />
      ) : null}

      {deleteServer ? (
        <DeleteServerDialog
          open
          server={deleteServer}
          onOpenChange={(open) => {
            if (!open) setDeleteServerId(null);
          }}
          onDeleted={(id) => {
            setSelection((current) => current.filter((item) => item !== id));
          }}
        />
      ) : null}

      {trendServer ? (
        <ServerTrendSheet
          open={trendOpen}
          server={trendServer}
          returnFocus={trendReturnFocus.current}
          onOpenChange={setTrendOpen}
          onClosed={() => setTrendServerId(null)}
        />
      ) : null}

      {batchConfirm ? (
        <AgentBatchUpgradeConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setBatchConfirm(null);
          }}
          serverIds={batchConfirm.serverIds}
          version={batchConfirm.version}
          onCreated={(batch) => {
            setSelection([]);
            setBatchProgressId(batch.id);
            setBatchProgressOpen(true);
          }}
        />
      ) : null}

      <AgentBatchUpgradeProgressDialog
        open={batchProgressOpen}
        onOpenChange={setBatchProgressOpen}
        batchId={batchProgressId}
      />
    </div>
    </TooltipProvider>
  );
}
