import { useState } from "react";
import { ChevronRightIcon, WaypointsIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/common";
import { Skeleton } from "@/components/ui/skeleton";
import { ChainTemplateInsightDialog } from "@/components/overview/ChainTemplateInsightDialog";
import {
  ChainTemplateKpis,
  ChainTemplateKpisSkeleton,
  type ChainTemplateKpiState,
} from "@/components/overview/ChainTemplateKpis";
import { PanelError } from "@/components/overview/PanelError";
import { errorText } from "@/lib/errors";
import {
  type ChainTemplateListItem,
  type ChainTemplateStatus,
  type ChainTemplateStatusKind,
} from "@/lib/chainTemplateInsight";
import { useChainTemplateInsights } from "@/lib/queries";
import { t, useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/** 模板名 1fr / 跳数 56 / 链数 140 / 用户数 140 / 状态 96 / chevron 24。 */
const LIST_GRID =
  "lg:grid-cols-[minmax(0,1fr)_56px_140px_140px_96px_24px]";

const STATUS_META: Record<
  ChainTemplateStatusKind,
  { labelKey: string; dot: string; text: string; titleKey: string }
> = {
  ok: {
    labelKey: "overview.chainTemplateInsight.statusOk",
    dot: "bg-success dark:bg-primary",
    text: "text-foreground",
    titleKey: "overview.chainTemplateInsight.statusOkTitle",
  },
  degraded: {
    labelKey: "overview.chainTemplateInsight.statusDegraded",
    dot: "bg-warning",
    text: "text-warning",
    titleKey: "overview.chainTemplateInsight.statusDegradedTitle",
  },
  blocked: {
    labelKey: "overview.chainTemplateInsight.statusBlocked",
    dot: "bg-destructive",
    text: "text-destructive",
    titleKey: "overview.chainTemplateInsight.statusBlockedTitle",
  },
  unknown: {
    labelKey: "overview.chainTemplateInsight.statusUnknown",
    dot: "bg-muted-foreground/60",
    text: "text-muted-foreground",
    titleKey: "overview.chainTemplateInsight.statusUnknownTitle",
  },
};

function statusCause(cause: string): string {
  if (cause === "member_offline") {
    return t("overview.chainTemplateInsight.causeMemberOffline");
  }
  if (cause === "disabled") {
    return t("overview.chainTemplateInsight.causeDisabled");
  }
  return cause;
}

function statusTitle(status: ChainTemplateStatus): string {
  const meta = STATUS_META[status.kind];
  const label = t(meta.labelKey);
  if (status.cause !== null) {
    return t("overview.chainTemplateInsight.statusCauseTitle", {
      status: label,
      cause: statusCause(status.cause),
    });
  }
  return t(meta.titleKey);
}

function StatusCell({
  status,
  muted = false,
  className,
}: {
  status: ChainTemplateStatus;
  /** 停用的模板：整个状态降为 muted，不跟着 blocked 变红。 */
  muted?: boolean;
  className?: string;
}) {
  // 停用只是降噪：文案仍是真实状态（如「阻断」），颜色退到 muted。
  const base = STATUS_META[status.kind];
  const meta = muted
    ? {
        labelKey: base.labelKey,
        dot: "bg-muted-foreground/40",
        text: "text-muted-foreground",
        titleKey: base.titleKey,
      }
    : base;
  return (
    <span
      data-template-status
      data-status={status.kind}
      data-muted={muted ? "true" : undefined}
      title={muted ? t("chainTemplates.disabled") : statusTitle(status)}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 text-xs font-medium whitespace-nowrap",
        meta.text,
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn("size-2 rounded-full", meta.dot)}
      />
      {t(meta.labelKey)}
    </span>
  );
}

function TemplateRow({
  item,
  onOpen,
}: {
  item: ChainTemplateListItem;
  onOpen: () => void;
}) {
  const statusLabel = t(STATUS_META[item.status.kind].labelKey);
  const label = t("overview.chainTemplateInsight.rowAria", {
    name: item.name,
    hops: item.hops,
    chains: item.chains,
    users: item.users,
    status: statusLabel,
  });
  return (
    <li className="border-b border-border/60 last:border-b-0">
      <button
        type="button"
        data-chain-template-row
        data-template-id={item.id}
        data-template-enabled={item.enabled ? "true" : "false"}
        data-template-chains={item.chains}
        data-template-users={item.users}
        data-status={item.status.kind}
        onClick={onOpen}
        aria-label={label}
        className={cn(
          "group grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-lg border border-transparent px-3 py-2 text-left outline-none transition-colors duration-150 hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50 active:bg-muted/60 lg:py-3",
          LIST_GRID,
        )}
      >
        <span
          data-template-row-lead
          className="flex min-w-0 items-center gap-2 lg:col-start-1 lg:row-start-1"
        >
          <span
            className="min-w-0 truncate text-sm font-medium"
            title={item.name}
          >
            {item.name}
          </span>
          {item.enabled ? null : (
            <Badge
              variant="outline"
              className="shrink-0 px-1 py-0 font-normal text-muted-foreground"
            >
              {t("chainTemplates.disabled")}
            </Badge>
          )}
        </span>

        <StatusCell
          status={item.status}
          muted={!item.enabled}
          className="col-start-2 row-start-1 justify-self-end lg:col-start-5 lg:row-start-1 lg:justify-self-start"
        />

        <span
          data-template-row-metrics
          className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs lg:contents"
        >
          <span className="inline-flex items-baseline gap-1 lg:col-start-2 lg:row-start-1">
            <span className="text-[11px] text-muted-foreground lg:hidden">
              {t("overview.chainTemplateInsight.colHops")}
            </span>
            <span className="font-mono text-sm tabular-nums">{item.hops}</span>
          </span>
          <span
            data-template-row-chains
            className="inline-flex items-baseline gap-1 lg:col-start-3 lg:row-start-1"
          >
            <span className="text-[11px] text-muted-foreground lg:hidden">
              {t("overview.chainTemplateInsight.mobileChains")}
            </span>
            <span className="font-mono text-sm tabular-nums">
              {item.chains}
            </span>
          </span>
          <span
            data-template-row-users
            className="inline-flex items-baseline gap-1 lg:col-start-4 lg:row-start-1"
          >
            <span className="text-[11px] text-muted-foreground lg:hidden">
              {t("overview.chainTemplateInsight.mobileUsers")}
            </span>
            <span className="font-mono text-sm tabular-nums">
              {item.users}
            </span>
          </span>
          <ChevronRightIcon
            aria-hidden="true"
            className="hidden size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-focus-visible:translate-x-0.5 lg:col-start-6 lg:row-start-1 lg:block"
          />
        </span>
      </button>
    </li>
  );
}

/**
 * 「链路时延 → 转发模板」子页：顶部四格 KPI + 模板列表。
 *
 * KPI 与列表共用同一份列表响应（前端聚合，不新增接口）：
 * 模板总数 / 使用中的模板 / 使用用户 / 异常模板。列表五列：
 * 模板名 / 跳数 / 使用它的转发链数 / 使用它的用户数 / 状态。
 * 旧主控 404 时整块降级成「需要新版本主控」，403（权限）照常走错误态；
 * 无模板时 KPI 显示 `—`，列表保留原空态。
 */
export function ChainTemplateInsightList() {
  useI18n();
  const query = useChainTemplateInsights();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const snapshot = query.data ?? null;
  const items = snapshot?.items ?? [];
  const selected = items.find((item) => item.id === selectedId) ?? null;

  // KPI 与列表共用同一份状态：KPI 不会在接口失败时停留在上一帧，
  // 也不会在没有模板时用 0 冒充「有数据」。
  const loading = query.isPending && query.data === undefined;
  const state: ChainTemplateKpiState =
    query.isError || snapshot === null
      ? "unavailable"
      : items.length === 0
        ? "empty"
        : "ready";

  return (
    <>
      <div className="space-y-4" data-chain-template-page>
        {loading ? (
          <ChainTemplateKpisSkeleton />
        ) : (
          <ChainTemplateKpis items={items} state={state} />
        )}
        <Card
          className="gap-0"
          data-chain-template-insight
          data-state={loading ? "loading" : state}
        >
          <CardHeader className="border-b border-border pb-4">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <CardTitle className="text-sm font-medium">
                {t("overview.chainTemplateInsight.sectionTitle")}
              </CardTitle>
              <div className="flex shrink-0 items-center gap-2">
                {snapshot !== null ? (
                  <Badge
                    variant="outline"
                    className="shrink-0 font-mono font-normal text-muted-foreground"
                  >
                    {t("overview.chainTemplateInsight.count", {
                      n: items.length,
                    })}
                  </Badge>
                ) : null}
              </div>
            </div>
          </CardHeader>
          <CardContent className="p-2">
            {query.isPending && query.data === undefined ? (
              <div
                className="flex flex-col gap-2 p-1"
                data-chain-template-skeleton
                aria-hidden="true"
              >
                {Array.from({ length: 3 }).map((_, index) => (
                  <div
                    key={index}
                    className="flex items-center justify-between gap-3 px-2 py-2"
                  >
                    <Skeleton className="h-3.5 w-40" />
                    <Skeleton className="h-3 w-16" />
                  </div>
                ))}
              </div>
            ) : query.isError ? (
              <PanelError
                message={errorText(
                  query.error,
                  t("overview.chainTemplateInsight.loadFailed"),
                )}
                retrying={query.isFetching}
                onRetry={() => void query.refetch()}
              />
            ) : snapshot === null ? (
              <EmptyState
                icon={WaypointsIcon}
                title={t("overview.chainTemplateInsight.unsupportedTitle")}
                description={t("overview.chainTemplateInsight.unsupportedDesc")}
                className="py-10"
              />
            ) : items.length === 0 ? (
              <EmptyState
                icon={WaypointsIcon}
                title={t("overview.chainTemplateInsight.emptyTitle")}
                className="py-10"
              />
            ) : (
              <>
                <div
                  data-chain-template-head
                  aria-hidden="true"
                  className={cn(
                    "hidden items-center gap-x-3 px-3 pb-1 text-left text-[11px] text-muted-foreground lg:grid",
                    LIST_GRID,
                  )}
                >
                  <span>{t("overview.chainTemplateInsight.colName")}</span>
                  <span>{t("overview.chainTemplateInsight.colHops")}</span>
                  <span>{t("overview.chainTemplateInsight.colChains")}</span>
                  <span>{t("overview.chainTemplateInsight.colUsers")}</span>
                  <span>{t("overview.chainTemplateInsight.colStatus")}</span>
                  <span />
                </div>
                <ul className="flex flex-col" data-chain-template-list>
                  {items.map((item) => (
                    <TemplateRow
                      key={item.id}
                      item={item}
                      onOpen={() => setSelectedId(item.id)}
                    />
                  ))}
                </ul>
              </>
            )}
          </CardContent>
        </Card>
      </div>
      <ChainTemplateInsightDialog
        key={selectedId ?? "closed"}
        item={selected}
        onClose={() => setSelectedId(null)}
      />
    </>
  );
}
