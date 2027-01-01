import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ChevronDownIcon, ServerIcon, ServerOffIcon, TriangleAlertIcon } from "lucide-react";
import { EmptyState, ListError } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ChainKpiCell, ChainKpiGrid, ChainKpiSkeletonGrid } from "./ChainKpi";
import { ResourceLineChart } from "./ResourceLineChart";
import { ServerUptimeTrendChart } from "./ServerUptimeTrendChart";
import WorldNodeMap from "./WorldNodeMap";
import { errorText } from "@/lib/errors";
import { useServerHealth, useServerHealthSummary } from "@/lib/queries";
import {
  RESOURCE_METRICS,
  SERVER_HEALTH_CURRENT_FRESH_SECS,
  anomalyWindowHours,
  buildAnomalyWindows,
  buildHeatmapColumns,
  buildHeatmapRows,
  buildResourceChartData,
  buildUptimeTrend,
  formatHourTick,
  formatMonthDayHour,
  formatPercent,
  groupHeatmapColumnsByDay,
  heatmapCell,
  isSummaryOnlyServerHealth,
  normalizeServerHealth,
  normalizeServerHealthKpi,
  resolveResourceMetric,
  resourceServerRows,
  type AnomalyWindow,
  type ResourceMetric,
  type ServerHealthKpi,
  type ServerHealthServer,
  type ServerHealthSnapshot,
} from "@/lib/serverHealth";
import {
  applyServerHealthMode,
  nextServerHealthVisible,
  resolveServerHealthMode,
  SERVER_HEALTH_PAGE_SIZE,
  type ServerHealthMode,
} from "@/lib/serverHealthView";
import { useIsDesktop } from "@/lib/useIsDesktop";
import { cn } from "@/lib/utils";
import { t, useI18n } from "@/i18n";

const RESOURCE_METRIC_LABEL: Record<ResourceMetric, string> = {
  load: "overview.serverHealth.metricLoad",
  memory: "overview.serverHealth.metricMemory",
  disk: "overview.serverHealth.metricDisk",
};

/** 异常窗口首屏最多渲染的条数；完整条数仍显示在卡头徽章里。 */
const ANOMALY_VISIBLE_LIMIT = 50;

/** 0 = 在线率最低（最浅），4 = 在线率最高（最深）；不引入新色相。 */
const STEP_CLASS = [
  "heatmap-step-0",
  "heatmap-step-1",
  "heatmap-step-2",
  "heatmap-step-3",
  "heatmap-step-4",
];

const UPTIME_BANDS = [
  { step: 0, label: "< 90%" },
  { step: 1, label: "90–95%" },
  { step: 2, label: "95–97%" },
  { step: 3, label: "97–99%" },
  { step: 4, label: "≥ 99%" },
] as const;

const ANOMALY_META: Record<
  AnomalyWindow["metric"],
  { labelKey: string; dot: string }
> = {
  offline: {
    labelKey: "overview.serverHealth.anomalyOffline",
    dot: "bg-destructive",
  },
  load: {
    labelKey: "overview.serverHealth.anomalyLoad",
    dot: "bg-warning",
  },
  memory: {
    labelKey: "overview.serverHealth.anomalyMemory",
    dot: "bg-warning",
  },
  disk: {
    labelKey: "overview.serverHealth.anomalyDisk",
    dot: "bg-warning",
  },
};

export default function ServerHealthView({
  selectedIds,
  filtered,
  allServerIds,
}: {
  /** 概览级筛选的选中集合；四个 tab 共用。 */
  selectedIds: readonly string[];
  /** 选中集合是否真的缩小了范围；全选时不传 `server_ids`。 */
  filtered: boolean;
  /** 全量服务器 id（`created_at DESC, id ASC`，与后端返回顺序一致），用于切页。 */
  allServerIds: readonly string[];
}) {
  useI18n();
  // 呈现方式的唯一来源是 URL：默认趋势不写参数，热力图写 `?mode=heatmap`。
  const [searchParams, setSearchParams] = useSearchParams();
  const mode = resolveServerHealthMode(searchParams.get("mode"));
  const onModeChange = (value: string) => {
    setSearchParams(
      (previous) =>
        applyServerHealthMode(previous, resolveServerHealthMode(value)),
      { replace: true },
    );
  };

  /*
   * 全量范围内的 id：未筛选 = 全部服务器；筛选 = 选中集合。
   *
   * 顺序沿用 `/api/v1/servers` 的 `created_at DESC, id ASC`（与后端
   * `repo::servers::list` 一致），这样「第 N 页」的 id 切片与接口返回的
   * 行序不会错位；选中集合本身的顺序（URL 里的点选顺序）不参与分页。
   */
  const scopeIds = useMemo(() => {
    if (!filtered) return allServerIds;
    const selected = new Set(selectedIds);
    return allServerIds.filter((id) => selected.has(id));
  }, [allServerIds, filtered, selectedIds]);
  const scopeKey = scopeIds.join(",");
  const emptyScope = filtered && selectedIds.length === 0;

  /*
   * 两个请求，各司其职：
   * 1. `summary_only=1` + **全量**筛选 id → 24h 汇总（KPI），没有 buckets；
   * 2. 普通请求 + **当前页** id（25 台/页，加载更多累计）→ 热力图 / 当前资源。
   *
   * 首屏 payload 因此只含一页的桶；KPI 仍是全量口径。旧主控忽略
   * `summary_only`、返回全量 `servers` 时，第 1 个请求被识别为降级快照，
   * 第 2 个请求的数据不再使用，按旧行为在本地切页。
   */
  const summaryQuery = useServerHealthSummary(
    168,
    3600,
    filtered ? scopeIds : [],
    !emptyScope,
  );
  const [visibleCount, setVisibleCount] = useState(SERVER_HEALTH_PAGE_SIZE);
  const pageKey = `${mode}|${scopeKey}`;
  const [trackedPageKey, setTrackedPageKey] = useState(pageKey);
  if (pageKey !== trackedPageKey) {
    // 筛选 / 模式变化回到第一页；render 期间重置，避免先画旧页数再被 effect 纠正。
    setTrackedPageKey(pageKey);
    setVisibleCount(SERVER_HEALTH_PAGE_SIZE);
  }
  const pageIds = useMemo(
    () => scopeIds.slice(0, visibleCount),
    [scopeIds, visibleCount],
  );
  const pageQuery = useServerHealth(
    168,
    3600,
    pageIds,
    !emptyScope && pageIds.length > 0,
  );

  if (emptyScope) return <EmptyServerHealthScope />;

  if (summaryQuery.isError) {
    return (
      <ServerHealthLoadError
        error={summaryQuery.error}
        retrying={summaryQuery.isFetching}
        onRetry={() => {
          void summaryQuery.refetch();
          void pageQuery.refetch();
        }}
      />
    );
  }

  // 只有首次加载才铺骨架；切筛选时继续渲染上一份快照。
  const summaryLoading =
    summaryQuery.isPending && summaryQuery.data === undefined;
  if (summaryLoading) return <ServerHealthSkeleton />;

  const summaryRaw = summaryQuery.data;
  if (summaryRaw === null || summaryRaw === undefined) {
    return <UnsupportedServerHealth />;
  }
  const summaryOnly = isSummaryOnlyServerHealth(summaryRaw);
  const kpi = normalizeServerHealthKpi(summaryRaw);
  if (kpi === null) return <UnsupportedServerHealth />;
  // 空库：没有服务器可展示（筛选到空集合已在上面处理）。
  if (scopeIds.length === 0) return <EmptyServerHealth />;

  let snapshot: ServerHealthSnapshot;
  let anomalySnapshot: ServerHealthSnapshot;
  let legacy = false;
  if (summaryOnly) {
    // 只有「要桶」的路径才依赖第 2 个请求；旧主控降级时它只是多余的一次请求，
    // 即使失败也不该把整块视图打成错误态。
    if (pageQuery.isError) {
      return (
        <ServerHealthLoadError
          error={pageQuery.error}
          retrying={pageQuery.isFetching}
          onRetry={() => {
            void pageQuery.refetch();
          }}
        />
      );
    }
    const pageLoading =
      pageIds.length > 0 &&
      pageQuery.isPending &&
      pageQuery.data === undefined;
    if (pageLoading) return <ServerHealthSkeleton />;
    const pageRaw = pageQuery.data;
    if (pageRaw === null || pageRaw === undefined) {
      return <UnsupportedServerHealth />;
    }
    const parsed = normalizeServerHealth(pageRaw);
    if (parsed.status === "unsupported") return <UnsupportedServerHealth />;
    // 防御：只保留本页请求的 id；后端按 id 筛过，正常是等价的。
    // 加载更多 / 切筛选时 `keepPreviousData` 会先给上一页的快照，这时不能按
    // **新**页 id 过滤，否则会闪出一帧空态；等新数据到了再过滤。
    const pageIdSet = new Set(pageIds);
    snapshot = {
      ...parsed.snapshot,
      servers:
        parsed.status === "empty" || !pageQuery.isPlaceholderData
          ? parsed.snapshot.servers.filter((server) =>
              pageIdSet.has(server.id),
            )
          : parsed.snapshot.servers,
    };
    anomalySnapshot = snapshot;
  } else {
    // 旧主控忽略了 summary_only：这就是旧版的一次全量快照，本地切页。
    legacy = true;
    const parsed = normalizeServerHealth(summaryRaw);
    if (parsed.status === "unsupported") return <UnsupportedServerHealth />;
    if (parsed.status === "empty") return <EmptyServerHealth />;
    const selected = new Set(selectedIds);
    const legacyServers = filtered
      ? parsed.snapshot.servers.filter((server) =>
          selected.has(server.id),
        )
      : parsed.snapshot.servers;
    anomalySnapshot = { ...parsed.snapshot, servers: legacyServers };
    snapshot = {
      ...parsed.snapshot,
      servers: legacyServers.slice(0, visibleCount),
    };
  }

  // 全量台数：新主控来自全量筛选 id；旧主控来自全量快照（两者都是筛选后口径）。
  const total = legacy ? anomalySnapshot.servers.length : scopeIds.length;
  const kpiView: ServerHealthKpi = legacy
    ? {
        ...kpi,
        uptime24h: anomalySnapshot.summary.uptime24h,
        uptime7d: anomalySnapshot.summary.uptime7d,
        anomalyServers: anomalySnapshot.summary.anomalyServers,
        diskMax: anomalySnapshot.summary.diskMax,
        maxDiskServer: anomalySnapshot.summary.maxDiskServer,
        serversWithoutSamples: anomalySnapshot.summary.serversWithoutSamples,
        offlineServers: anomalySnapshot.summary.offlineServers,
        resourceServers: anomalySnapshot.summary.resourceServers,
      }
    : kpi;

  return (
    <ServerHealthBody
      snapshot={snapshot}
      anomalySnapshot={anomalySnapshot}
      kpi={kpiView}
      total={total}
      loadedOnly={!legacy}
      selectedIds={scopeIds}
      filtered={filtered}
      mode={mode}
      onModeChange={onModeChange}
      loading={pageQuery.isFetching}
      onLoadMore={() => {
        // 基于**已加载**的台数追加下一页；请求还没回来时重复点击不会跳页。
        setVisibleCount((current) =>
          nextServerHealthVisible(
            Math.min(current, snapshot.servers.length || current),
            total,
          ),
        );
      }}
    />
  );
}

function ServerHealthBody({
  snapshot,
  anomalySnapshot,
  kpi,
  total,
  loadedOnly,
  selectedIds,
  filtered,
  mode,
  onModeChange,
  onLoadMore,
  loading,
}: {
  /** 当前页（新主控）或切片后的旧快照（旧主控），供热力图 / 当前资源。 */
  snapshot: ServerHealthSnapshot;
  /** 异常窗口的数据源：旧主控是全量；新主控是已加载页。 */
  anomalySnapshot: ServerHealthSnapshot;
  kpi: ServerHealthKpi;
  /** 全量筛选口径的台数。 */
  total: number;
  /** 异常列表是否只覆盖已加载页（新主控为 true）。 */
  loadedOnly: boolean;
  selectedIds: readonly string[];
  filtered: boolean;
  mode: ServerHealthMode;
  onModeChange: (value: string) => void;
  onLoadMore: () => void;
  loading: boolean;
}) {
  const desktop = useIsDesktop();
  const selectedServers = snapshot.servers;
  const scopeCount = total;
  const sampleServers = Math.max(
    0,
    scopeCount - (kpi.serversWithoutSamples ?? 0),
  );
  const uptimeHint =
    kpi.uptime7d === null
      ? t("overview.serverHealth.uptimeHintNoWeek")
      : t(
          sampleServers === 1
            ? "overview.serverHealth.uptimeHintOne"
            : "overview.serverHealth.uptimeHint",
          {
            seven: formatPercent(kpi.uptime7d),
            n: sampleServers,
          },
        );
  const samplingHint =
    kpi.serversWithoutSamples === null
      ? t("overview.serverHealth.samplingHintUnknown")
      : kpi.serversWithoutSamples > 0
        ? t("overview.serverHealth.samplingHint", {
            n: kpi.serversWithoutSamples,
          })
        : t("overview.serverHealth.samplingHintNone");
  const hasBreakdown =
    kpi.offlineServers !== null && kpi.resourceServers !== null;
  const anomalyHint = hasBreakdown
    ? kpi.offlineServers! + kpi.resourceServers! > 0
      ? t("overview.serverHealth.anomalyHint", {
          offline: kpi.offlineServers!,
          resource: kpi.resourceServers!,
        })
      : t("overview.serverHealth.anomalyHintNone")
    : kpi.anomalyServers > 0
      ? t("overview.serverHealth.anomalyHintSummary", {
          n: kpi.anomalyServers,
        })
      : t("overview.serverHealth.anomalyHintSummaryNone");
  const diskHint =
    kpi.diskMax === null
      ? t("overview.serverHealth.diskHintNoData")
      : kpi.maxDiskServer
        ? t("overview.serverHealth.diskHint", {
            name: kpi.maxDiskServer,
          })
        : t("overview.serverHealth.diskHintNoName");

  if (selectedServers.length === 0) {
    return (
      <Card>
        <CardContent>
          <EmptyState
            size="sm"
            icon={ServerOffIcon}
            title={
              selectedIds.length === 0
                ? t("overview.scope.emptyTitle")
                : t("overview.scope.noDataTitle")
            }
            description={
              selectedIds.length === 0
                ? t("overview.scope.emptyDesc")
                : t("overview.scope.noDataDesc")
            }
            className="py-16"
          />
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4" data-server-health>
      <ChainKpiGrid data-server-kpis>
        <ChainKpiCell
          label={t("overview.serverHealth.uptime24")}
          value={formatPercent(kpi.uptime24h)}
          hint={uptimeHint}
        />
        <ChainKpiCell
          label={t("overview.serverHealth.samplingCoverage")}
          value={
            kpi.serversWithoutSamples === null
              ? "—"
              : `${sampleServers} / ${scopeCount}`
          }
          hint={samplingHint}
        />
        <ChainKpiCell
          label={t("overview.serverHealth.anomalyServers")}
          value={String(kpi.anomalyServers)}
          hint={anomalyHint}
        />
        <ChainKpiCell
          label={t("overview.serverHealth.diskMax")}
          value={formatPercent(kpi.diskMax)}
          hint={diskHint}
        />
      </ChainKpiGrid>

      <WorldNodeMap selectedIds={selectedIds} filtered={filtered} />

      <HeatmapCard
        snapshot={snapshot}
        servers={selectedServers}
        total={scopeCount}
        loading={loading}
        onLoadMore={onLoadMore}
        desktop={desktop}
        mode={mode}
        onModeChange={onModeChange}
      />

      <section className="grid gap-4 xl:grid-cols-3">
        <CurrentResourcesCard
          snapshot={snapshot}
          total={scopeCount}
          loading={loading}
          onLoadMore={onLoadMore}
          className="xl:col-span-2"
        />
        <AnomalyWindowsCard
          snapshot={anomalySnapshot}
          loadedOnly={loadedOnly}
          loaded={selectedServers.length}
          total={scopeCount}
        />
      </section>
    </div>
  );
}

function LegendTexture({
  kind,
  label,
}: {
  kind: "nosample" | "offline";
  label: string;
}) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span
        aria-hidden="true"
        className={cn(
          "size-3 rounded-[3px]",
          kind === "offline" ? "heatmap-offline" : "heatmap-nosample",
        )}
      />
      {label}
    </span>
  );
}

function UptimeLegend({ approximate }: { approximate: boolean }) {
  return (
    <div
      data-heatmap-legend
      className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-muted-foreground"
    >
      <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-muted-foreground">
          {t("overview.serverHealth.legendBad")}
        </span>
        {UPTIME_BANDS.map((band) => (
          <span
            key={band.step}
            className="inline-flex items-center gap-1 whitespace-nowrap"
          >
            <span
              aria-hidden="true"
              className={cn("size-3 rounded-[3px]", STEP_CLASS[band.step])}
            />
            {band.label}
          </span>
        ))}
        <span className="text-muted-foreground">
          {t("overview.serverHealth.legendGood")}
        </span>
      </span>
      <LegendTexture
        kind="offline"
        label={t("overview.serverHealth.legendOffline")}
      />
      <LegendTexture
        kind="nosample"
        label={t("overview.serverHealth.legendNoSample")}
      />
      {approximate ? (
        <span
          data-heatmap-approx
          className="inline-flex items-center gap-1 whitespace-nowrap text-warning"
          title={t("overview.serverHealth.legendApproximateHint")}
        >
          <TriangleAlertIcon className="size-3" aria-hidden="true" />
          {t("overview.serverHealth.legendApproximate")}
        </span>
      ) : null}
    </div>
  );
}

function heatmapCellClass(
  state: "sample" | "offline" | "nosample",
  step: number | null,
) {
  if (state === "offline") return "heatmap-offline";
  if (state === "nosample") return "heatmap-nosample";
  return STEP_CLASS[step ?? 0];
}

function cellLabel(
  serverName: string,
  ts: number,
  cell: ReturnType<typeof heatmapCell>,
): string {
  const time = formatMonthDayHour(ts);
  if (cell.state === "nosample") {
    return t("overview.serverHealth.cellNoSample", {
      name: serverName,
      time,
    });
  }
  if (cell.state === "offline") {
    return t("overview.serverHealth.cellOffline", {
      name: serverName,
      time,
    });
  }
  return t("overview.serverHealth.cellTitle", {
    name: serverName,
    time,
    value: formatPercent(cell.value),
  });
}

function ServerHealthPager({
  shown,
  total,
  loading,
  onLoadMore,
}: {
  shown: number;
  total: number;
  /** 下一页请求中：按钮禁用，避免连点把页数跳过头。 */
  loading: boolean;
  onLoadMore: () => void;
}) {
  if (total <= SERVER_HEALTH_PAGE_SIZE) return null;
  const remaining = Math.max(0, total - shown);
  return (
    <nav
      data-slot="server-health-pagination"
      data-shown={shown}
      data-total={total}
      data-loading={loading ? "true" : "false"}
      aria-label={t("overview.serverHealth.paginationAria")}
      className="mt-2 flex flex-col items-start gap-2 border-t border-border pt-2 text-[11px] sm:flex-row sm:items-center sm:justify-between"
    >
      <span
        data-slot="server-health-pagination-count"
        className="tnum text-muted-foreground"
      >
        {t("overview.serverHealth.paginationLoaded", { shown, total })}
      </span>
      {remaining > 0 ? (
        <Button
          data-slot="server-health-load-more"
          variant="outline"
          size="sm"
          disabled={loading}
          onClick={onLoadMore}
          aria-label={t("overview.serverHealth.paginationLoadMoreAria", {
            remaining,
          })}
        >
          {t("overview.serverHealth.paginationLoadMore", { remaining })}
        </Button>
      ) : (
        <span
          data-slot="server-health-all-loaded"
          className="text-muted-foreground"
        >
          {t("overview.serverHealth.paginationAllLoaded")}
        </span>
      )}
    </nav>
  );
}

function HeatmapCard({
  snapshot,
  servers,
  total,
  loading,
  onLoadMore,
  desktop,
  mode,
  onModeChange,
}: {
  snapshot: ServerHealthSnapshot;
  /** 已加载的服务器（新主控 = 当前页；旧主控 = 本地切片）。 */
  servers: ServerHealthServer[];
  /** 全量筛选口径的台数（分页页脚的 total）。 */
  total: number;
  /** 下一页请求中。 */
  loading: boolean;
  onLoadMore: () => void;
  desktop: boolean;
  /** 热力图 / 趋势；由 `?mode=` 决定。 */
  mode: ServerHealthMode;
  onModeChange: (value: string) => void;
}) {
  const stepSecs = Math.max(1, snapshot.window.bucketSecs || 3600);
  const columns = useMemo(
    () => buildHeatmapColumns(snapshot, 168),
    [snapshot],
  );
  /*
   * 服务端按页返回桶：这里拿到的 `servers` 已经是当前页（25 台/页，
   * 「加载更多」累计），不再在前端二次切片。260 台 × 168 小时的 DOM /
   * payload 都从源头降下来了；离线聚合行只汇总已加载的服务器。
   */
  // 全程没有在线样本的行默认折叠成一行；展开状态只影响这张卡。
  const [offlineExpanded, setOfflineExpanded] = useState(false);
  const heatmapRows = useMemo(
    () =>
      buildHeatmapRows(servers, columns, stepSecs, {
        offlineExpanded,
      }),
    [servers, columns, stepSecs, offlineExpanded],
  );
  const serverRowCount = useMemo(
    () =>
      heatmapRows.reduce(
        (count, row) => count + (row.kind === "server" ? 1 : 0),
        0,
      ),
    [heatmapRows],
  );
  const offlineServers = useMemo(() => {
    const row = heatmapRows.find((item) => item.kind === "offline-group");
    return row?.kind === "offline-group" ? row.servers : [];
  }, [heatmapRows]);
  const offlineTooltip =
    offlineServers.length === 0
      ? ""
      : t("overview.serverHealth.offlineGroupTooltip", {
          n: offlineServers.length,
          names: offlineServers.map((server) => server.name).join(" · "),
        });
  const offlineToggle = t(
    offlineExpanded
      ? "overview.serverHealth.offlineGroupCollapse"
      : "overview.serverHealth.offlineGroupExpand",
    { n: offlineServers.length },
  );
  const dayGroups = useMemo(
    () => groupHeatmapColumnsByDay(columns),
    [columns],
  );
  const hourGroups = useMemo(() => {
    const groups: { label: string; columns: number }[] = [];
    for (let index = 0; index < columns.length; index += 6) {
      const chunk = columns.slice(index, index + 6);
      groups.push({
        label: formatHourTick(chunk[0].ts),
        columns: chunk.length,
      });
    }
    return groups;
  }, [columns]);
  const dayStarts = useMemo(() => {
    const starts = new Set<number>();
    let index = 0;
    for (const group of dayGroups) {
      starts.add(index);
      index += group.columns;
    }
    return starts;
  }, [dayGroups]);

  const trend = useMemo(() => buildUptimeTrend(snapshot, 168), [snapshot]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const tipWrapRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState({
    row: 0,
    col: Math.max(0, columns.length - 1),
  });

  /**
   * 悬停 / 聚焦 / 触摸都立即显示。原生 `title` 有 1–3 秒延迟，不能用于
   * 「鼠标进入格子 → 提示出现」的即时反馈，因此改成受控浮层。
   *
   * 这里直接写 DOM 而不是 `useState`：热力图有 12×168 个格子，置 state 会
   * 让整张网格重渲染，反而把「立即显示」拖到 100ms 以上。
   */
  function showTip(target: HTMLElement, label: string) {
    const wrap = tipWrapRef.current;
    const tip = tipRef.current;
    if (!wrap || !tip) return;
    const wrapRect = wrap.getBoundingClientRect();
    const cellRect = target.getBoundingClientRect();
    const width = Math.min(288, Math.max(160, wrapRect.width - 16));
    const left = Math.min(
      Math.max(4, cellRect.left - wrapRect.left + cellRect.width / 2 - width / 2),
      Math.max(4, wrapRect.width - width - 4),
    );
    const aboveTop = cellRect.top - wrapRect.top - 6;
    const belowTop = cellRect.bottom - wrapRect.top + 6;
    const above = aboveTop >= 36;
    const top = above
      ? aboveTop
      : Math.min(belowTop, Math.max(4, wrapRect.height - 34));
    tip.textContent = label;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
    tip.style.width = `${width}px`;
    tip.style.transform = above ? "translateY(-100%)" : "none";
    tip.hidden = false;
  }

  function hideTip() {
    if (tipRef.current) tipRef.current.hidden = true;
  }

  useEffect(() => {
    const element = scrollRef.current;
    if (element) element.scrollLeft = element.scrollWidth;
  }, [columns.length, servers.length]);

  const focusRow = Math.min(focus.row, Math.max(0, serverRowCount - 1));
  const focusCol = Math.min(focus.col, Math.max(0, columns.length - 1));

  const heatmapVars = {
    "--heatmap-cell-size": desktop ? "14px" : "9px",
    "--heatmap-gap": "2px",
    "--heatmap-group-row-height": desktop ? "28px" : "24px",
  } as CSSProperties;
  const gridStyle: CSSProperties = {
    gridTemplateColumns: `repeat(${columns.length}, var(--heatmap-cell-size))`,
    columnGap: "var(--heatmap-gap)",
  };
  const first = columns[0]?.ts;
  const last = columns.at(-1)?.ts;

  function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (!target.hasAttribute("data-heatmap-cell")) return;
    const row = Number(target.dataset.row ?? 0);
    const col = Number(target.dataset.col ?? 0);
    let nextRow = row;
    let nextCol = col;
    switch (event.key) {
      case "ArrowLeft":
        nextCol = Math.max(0, col - 1);
        break;
      case "ArrowRight":
        nextCol = Math.min(columns.length - 1, col + 1);
        break;
      case "ArrowUp":
        nextRow = Math.max(0, row - 1);
        break;
      case "ArrowDown":
        // `row` 是可见服务器行的序号，折叠的聚合行没有序号，天然被跳过。
        nextRow = Math.min(serverRowCount - 1, row + 1);
        break;
      case "Home":
        nextCol = 0;
        break;
      case "End":
        nextCol = columns.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    setFocus({ row: nextRow, col: nextCol });
    requestAnimationFrame(() => {
      scrollRef.current
        ?.querySelector<HTMLElement>(
          `[data-heatmap-cell][data-row="${nextRow}"][data-col="${nextCol}"]`,
        )
        ?.focus();
    });
  }

  return (
    <Card className="min-w-0 gap-0" data-heatmap-card data-uptime-mode={mode}>
      <CardHeader className="border-b border-border pb-4">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-medium">
            {t("overview.serverHealth.heatmapTitle")}
          </CardTitle>
          <div className="flex min-w-0 items-center gap-2">
            <Badge
              variant="outline"
              className="shrink-0 font-normal text-muted-foreground"
            >
              {t("overview.serverHealth.metricUptime")}
            </Badge>
            <Tabs value={mode} onValueChange={onModeChange}>
              <TabsList
                aria-label={t("overview.serverHealth.uptimeModeAria")}
                data-uptime-mode-tabs
                className="max-w-full overflow-x-auto"
              >
                <TabsTrigger value="heatmap" className="px-2 text-xs">
                  {t("overview.serverHealth.uptimeModeHeatmap")}
                </TabsTrigger>
                <TabsTrigger value="trend" className="px-2 text-xs">
                  {t("overview.serverHealth.uptimeModeTrend")}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
        </div>
        {mode === "heatmap" ? (
          <UptimeLegend approximate={snapshot.approximateUptime} />
        ) : null}
      </CardHeader>

      <CardContent className="min-w-0 p-2 sm:p-4">
        {servers.length === 0 ? (
          <EmptyState
            size="sm"
            icon={ServerOffIcon}
            title={t("overview.scope.emptyTitle")}
            description={t("overview.scope.emptyDesc")}
            className="py-12"
          />
        ) : mode === "trend" ? (
          <ServerUptimeTrendChart
            trend={trend}
            approximate={snapshot.approximateUptime}
          />
        ) : (
          <div
            ref={tipWrapRef}
            role="group"
            aria-label={t("overview.serverHealth.heatmapAria", {
              n: servers.length,
            })}
            data-heatmap
            style={heatmapVars}
            className="relative"
            onMouseLeave={hideTip}
          >
            <div
              className="max-h-[420px] overflow-y-auto pr-1"
              data-heatmap-row-scroll
            >
              <div className="flex min-w-0 gap-1 sm:gap-2">
                <div className="w-[80px] shrink-0 sm:w-[120px]">
                  <div
                    style={{
                      height: "calc(var(--heatmap-cell-size) * 2 + 4px)",
                    }}
                  />
                  <div
                    className="flex flex-col"
                    style={{ gap: "var(--heatmap-gap)" }}
                  >
                    {heatmapRows.map((row) => {
                      if (row.kind === "offline-group") {
                        return (
                          <button
                            key="offline-group"
                            type="button"
                            data-heatmap-offline-row-name
                            aria-expanded={offlineExpanded}
                            aria-label={`${offlineTooltip} · ${offlineToggle}`}
                            onClick={() =>
                              setOfflineExpanded((value) => !value)
                            }
                            onMouseEnter={(event) =>
                              showTip(event.currentTarget, offlineTooltip)
                            }
                            onFocus={(event) =>
                              showTip(event.currentTarget, offlineTooltip)
                            }
                            onBlur={hideTip}
                            className="flex w-full items-center gap-0.5 overflow-hidden rounded-[3px] text-left text-muted-foreground outline-none transition-colors duration-150 hover:bg-muted/40 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                            style={{
                              height: "var(--heatmap-group-row-height)",
                            }}
                          >
                            <ChevronDownIcon
                              aria-hidden="true"
                              className={cn(
                                "size-3 shrink-0 transition-transform duration-150",
                                !offlineExpanded && "-rotate-90",
                              )}
                            />
                            <span className="truncate text-[11px] leading-none">
                              {t("overview.serverHealth.offlineGroup", {
                                n: row.servers.length,
                              })}
                            </span>
                          </button>
                        );
                      }
                      const server = row.server;
                      return (
                        <div
                          key={server.id}
                          className="flex items-center gap-1.5 overflow-hidden"
                          style={{ height: "var(--heatmap-cell-size)" }}
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              "size-1.5 shrink-0 rounded-full",
                              server.status === "online"
                                ? "bg-success dark:bg-primary"
                                : server.status === "offline"
                                  ? "bg-muted-foreground/40"
                                  : "bg-muted-foreground/30",
                            )}
                          />
                          <span
                            className="truncate text-[11px] leading-none"
                            title={server.name}
                          >
                            {server.name}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div
                  ref={scrollRef}
                  className="min-w-0 flex-1 overflow-x-auto pb-1"
                  data-heatmap-scroll
                  onScroll={hideTip}
                >
                  <div style={{ width: "max-content" }}>
                    <div
                      className="flex flex-col"
                      style={{ gap: "var(--heatmap-gap)" }}
                    >
                      <div
                        className="grid text-[11px] text-muted-foreground"
                        style={gridStyle}
                      >
                        {dayGroups.map((group, index) => (
                          <span
                            key={`${group.day}-${index}`}
                            className="whitespace-nowrap text-center"
                            style={{ gridColumn: `span ${group.columns}` }}
                          >
                            {group.day}
                          </span>
                        ))}
                      </div>
                      <div
                        className="grid text-[11px] text-muted-foreground"
                        style={gridStyle}
                      >
                        {hourGroups.map((group, index) => (
                          <span
                            key={`${group.label}-${index}`}
                            className="truncate text-center"
                            style={{ gridColumn: `span ${group.columns}` }}
                          >
                            {group.label}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div
                      role="grid"
                      aria-label={t("overview.serverHealth.heatmapAria", {
                        n: servers.length,
                      })}
                      aria-rowcount={heatmapRows.length}
                      aria-colcount={columns.length}
                      className="mt-0.5 flex flex-col"
                      style={{ gap: "var(--heatmap-gap)" }}
                      onKeyDown={moveFocus}
                      onMouseLeave={hideTip}
                    >
                      {heatmapRows.map((row) => {
                        if (row.kind === "offline-group") {
                          return (
                            <div
                              key="offline-group"
                              role="row"
                              aria-label={offlineTooltip}
                              data-heatmap-offline-row
                              className="grid cursor-pointer"
                              style={{
                                ...gridStyle,
                                height: "var(--heatmap-group-row-height)",
                              }}
                              onMouseEnter={(event) =>
                                showTip(event.currentTarget, offlineTooltip)
                              }
                              onClick={() =>
                                setOfflineExpanded((value) => !value)
                              }
                            >
                              <div
                                role="gridcell"
                                aria-label={t(
                                  "overview.serverHealth.offlineGroup",
                                  { n: row.servers.length },
                                )}
                                className="heatmap-offline h-full w-full rounded-[3px] opacity-70 transition-opacity duration-150 hover:opacity-100"
                                style={{ gridColumn: "1 / -1" }}
                              />
                            </div>
                          );
                        }
                        const server = row.server;
                        const rowIndex = row.row;
                        return (
                          <div
                            key={server.id}
                            role="row"
                            aria-label={server.name}
                            data-heatmap-row
                            className="grid"
                            style={gridStyle}
                          >
                            {columns.map((column, colIndex) => {
                              const cell = heatmapCell(
                                server,
                                column.ts,
                                stepSecs,
                              );
                              const label = cellLabel(
                                server.name,
                                column.ts,
                                cell,
                              );
                              const focused =
                                focusRow === rowIndex &&
                                focusCol === colIndex;
                              return (
                                <div
                                  key={`${server.id}-${column.ts}`}
                                  role="gridcell"
                                  tabIndex={focused ? 0 : -1}
                                  data-heatmap-cell
                                  data-row={rowIndex}
                                  data-col={colIndex}
                                  data-state={cell.state}
                                  data-step={cell.step ?? ""}
                                  aria-label={label}
                                  onMouseEnter={(event) =>
                                    showTip(event.currentTarget, label)
                                  }
                                  onPointerDown={(event) => {
                                    // 390 触摸端没有 hover；点按也要立即出提示。
                                    if (event.pointerType !== "mouse") {
                                      showTip(event.currentTarget, label);
                                    }
                                  }}
                                  onFocus={(event) => {
                                    setFocus({
                                      row: rowIndex,
                                      col: colIndex,
                                    });
                                    showTip(event.currentTarget, label);
                                  }}
                                  onBlur={hideTip}
                                  className={cn(
                                    "aspect-square w-full rounded-[3px] outline-none transition-[box-shadow] duration-100 focus-visible:ring-2 focus-visible:ring-ring",
                                    heatmapCellClass(
                                      cell.state,
                                      cell.step,
                                    ),
                                    dayStarts.has(colIndex) &&
                                      "heatmap-day-start",
                                  )}
                                />
                              );
                            })}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
              <span>
                {first === undefined || last === undefined
                  ? t("overview.serverHealth.heatmapNoSamples")
                  : t("overview.serverHealth.heatmapRange", {
                      start: formatMonthDayHour(first),
                      end: formatMonthDayHour(last),
                    })}
              </span>
              <span>
                {desktop
                  ? t("overview.serverHealth.heatmapScrollAll")
                  : t("overview.serverHealth.heatmapScrollMobile")}
              </span>
            </div>
            <ServerHealthPager
              shown={servers.length}
              total={total}
              loading={loading}
              onLoadMore={onLoadMore}
            />
            {snapshot.hasSamples ? null : (
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t("overview.serverHealth.heatmapNoSamples")}
              </p>
            )}
            <div
              ref={tipRef}
              data-heatmap-tooltip
              role="tooltip"
              hidden
              className="pointer-events-none absolute top-0 left-0 z-20 rounded-md border border-border bg-popover px-2 py-1 text-[11px] leading-normal text-popover-foreground shadow-md/30"
            />
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function CurrentResourcesCard({
  snapshot,
  total,
  loading,
  onLoadMore,
  className,
}: {
  /** 已加载页的快照：服务端只回这一页的桶；折线只能画这些服务器。 */
  snapshot: ServerHealthSnapshot;
  /** 全量筛选口径的台数（分页页脚的 total）。 */
  total: number;
  loading: boolean;
  onLoadMore: () => void;
  className?: string;
}) {
  const [metric, setMetric] = useState<ResourceMetric>("load");
  // 优先用真实采样时间（current.sampled_at）；旧主控只有桶时间时退回 latestTs。
  const sampleAt = snapshot.latestSampleTs;
  const latest = sampleAt ?? snapshot.latestTs;
  const sampleStale =
    sampleAt !== null &&
    snapshot.window.generatedAt !== null &&
    snapshot.window.generatedAt - sampleAt >
      SERVER_HEALTH_CURRENT_FRESH_SECS;
  /*
   * 多序列折线：数据页与热力图共用（服务端按页下发桶），这里只对
   * **已加载**的服务器按当前指标排序；切换指标不会改变已加载页，只是
   * 换一个排序维度。图例默认选前 5 台，其余逐台切换。
   */
  const rows = useMemo(
    () => resourceServerRows(snapshot, metric, Number.POSITIVE_INFINITY),
    [snapshot, metric],
  );
  const seriesIds = useMemo(
    () => rows.map((row) => row.serverId),
    [rows],
  );
  const defaultVisibleIds = useMemo(
    () => seriesIds.slice(0, 5),
    [seriesIds],
  );
  const columns = useMemo(
    () => buildHeatmapColumns(snapshot, 168),
    [snapshot],
  );
  const chartData = useMemo(
    () => buildResourceChartData(snapshot, metric, seriesIds, columns),
    [snapshot, metric, seriesIds, columns],
  );

  return (
    <Card
      className={cn("flex min-w-0 flex-col gap-0", className)}
      data-resource-card
    >
      <CardHeader className="border-b border-border pb-4">
        <div className="flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <CardTitle className="text-sm font-medium">
              {t("overview.serverHealth.currentTitle")}
            </CardTitle>
            <Tabs
              value={metric}
              onValueChange={(value) =>
                setMetric(resolveResourceMetric(value))
              }
            >
              <TabsList
                aria-label={t("overview.serverHealth.resourceMetricAria")}
                className="max-w-full overflow-x-auto"
              >
                {RESOURCE_METRICS.map((value) => (
                  <TabsTrigger
                    key={value}
                    value={value}
                    className="px-2 text-xs"
                  >
                    {t(RESOURCE_METRIC_LABEL[value])}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
          {latest === null ? null : (
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
              <Badge
                variant="outline"
                className="font-normal text-muted-foreground"
              >
                {t(
                  sampleAt === null
                    ? "overview.serverHealth.currentSnapshot"
                    : "overview.serverHealth.currentSampledAt",
                  { time: formatMonthDayHour(latest) },
                )}
              </Badge>
              {sampleStale ? (
                <Badge
                  variant="destructive"
                  className="font-normal"
                  title={t("overview.serverHealth.currentStaleHint")}
                >
                  {t("overview.serverHealth.currentStale")}
                </Badge>
              ) : null}
            </div>
          )}
        </div>
      </CardHeader>

      <CardContent className="flex min-h-0 min-w-0 flex-1 flex-col p-2 sm:p-4">
        <ResourceLineChart
          key={`${metric}-${defaultVisibleIds.join(",")}`}
          data={chartData}
          metric={metric}
          defaultVisibleIds={defaultVisibleIds}
        />
        <ServerHealthPager
          shown={snapshot.servers.length}
          total={total}
          loading={loading}
          onLoadMore={onLoadMore}
        />
      </CardContent>
      <p className="px-4 pt-1 pb-4 text-[11px] leading-normal text-muted-foreground">
        {t("overview.serverHealth.resourceFootnote")}
      </p>
    </Card>
  );
}

function AnomalyRow({
  window,
  bucketSecs,
}: {
  window: AnomalyWindow;
  bucketSecs: number;
}) {
  const meta = ANOMALY_META[window.metric];
  const hours = anomalyWindowHours(window, bucketSecs);
  const end = window.ongoing
    ? t("overview.serverHealth.anomalyNow")
    : formatMonthDayHour(window.endTs);

  return (
    <li className="flex items-start gap-2 rounded-md px-2.5 py-2 transition-colors duration-150 hover:bg-muted/40">
      <span
        aria-hidden="true"
        className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", meta.dot)}
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline justify-between gap-2">
          <span className="truncate text-sm" title={window.serverName}>
            {window.serverName}
          </span>
          <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
            {t("overview.serverHealth.anomalyDuration", { n: hours })}
          </span>
        </div>
        <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
          {t(meta.labelKey)} · {formatMonthDayHour(window.startTs)} – {end}
        </p>
      </div>
    </li>
  );
}

function AnomalyWindowsCard({
  snapshot,
  loadedOnly,
  loaded,
  total,
  className,
}: {
  /** 旧主控 = 全量服务器；新主控 = 已加载页（服务端只下发了这些桶）。 */
  snapshot: ServerHealthSnapshot;
  /** 列表是否只覆盖已加载服务器；是则在页脚说明范围。 */
  loadedOnly: boolean;
  loaded: number;
  total: number;
  className?: string;
}) {
  const windows = useMemo(
    () =>
      buildAnomalyWindows(
        snapshot.servers,
        snapshot.window.bucketSecs,
        snapshot.latestTs,
      ),
    [snapshot],
  );
  // 异常窗口是逐台派生的摘要列表，不是分页主体；首屏只挂前 50 条，
  // 卡头徽章仍显示当前数据源的条数，超出部分明确写出「显示前 N 条」。
  const visibleWindows = windows.slice(0, ANOMALY_VISIBLE_LIMIT);

  return (
    <Card className={cn("flex flex-col gap-0", className)}>
      <CardHeader className="border-b border-border pb-4">
        <div className="flex min-h-8 min-w-0 items-center justify-between gap-2">
          <CardTitle className="text-sm font-medium">
            {t("overview.serverHealth.anomalyTitle")}
          </CardTitle>
          {windows.length === 0 ? null : (
            <Badge
              variant="outline"
              className="shrink-0 border-transparent bg-warning/10 font-normal text-warning"
            >
              {t(
                windows.length === 1
                  ? "overview.serverHealth.anomalyCountOne"
                  : "overview.serverHealth.anomalyCount",
                { n: windows.length },
              )}
            </Badge>
          )}
        </div>
      </CardHeader>
      {windows.length === 0 ? (
        <EmptyState
          size="sm"
          icon={ServerOffIcon}
          title={t("overview.serverHealth.anomalyEmpty")}
          className="py-10"
        />
      ) : (
        <CardContent className="max-h-[420px] overflow-y-auto p-2">
          <ul className="flex flex-col gap-0.5">
            {visibleWindows.map((window) => (
              <AnomalyRow
                key={window.key}
                window={window}
                bucketSecs={snapshot.window.bucketSecs}
              />
            ))}
          </ul>
          {windows.length > visibleWindows.length ? (
            <p
              data-slot="server-health-anomaly-truncated"
              className="px-2.5 pt-2 pb-1 text-[11px] text-muted-foreground"
            >
              {t("overview.serverHealth.anomalyTruncated", {
                shown: visibleWindows.length,
                total: windows.length,
              })}
            </p>
          ) : null}
          {loadedOnly && loaded < total ? (
            <p
              data-slot="server-health-anomaly-loaded"
              className="px-2.5 pt-2 pb-1 text-[11px] text-muted-foreground"
            >
              {t("overview.serverHealth.anomalyLoadedOnly", {
                loaded,
                total,
              })}
            </p>
          ) : null}
        </CardContent>
      )}
    </Card>
  );
}

function ServerHealthLoadError({
  error,
  retrying,
  onRetry,
}: {
  error: unknown;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <Card>
      <CardContent>
        <ListError
          title={t("overview.serverHealth.loadFailed")}
          message={errorText(
            error,
            t("overview.serverHealth.loadFailed"),
          )}
          retrying={retrying}
          onRetry={onRetry}
        />
      </CardContent>
    </Card>
  );
}

function UnsupportedServerHealth() {
  return (
    <Card>
      <CardContent>
        <EmptyState
          icon={ServerIcon}
          title={t("overview.serverHealth.unsupportedTitle")}
          description={t("overview.serverHealth.unsupportedDesc")}
          className="py-16"
        />
      </CardContent>
    </Card>
  );
}

function EmptyServerHealthScope() {
  return (
    <Card>
      <CardContent>
        <EmptyState
          size="sm"
          icon={ServerOffIcon}
          title={t("overview.scope.emptyTitle")}
          description={t("overview.scope.emptyDesc")}
          className="py-16"
        />
      </CardContent>
    </Card>
  );
}

function EmptyServerHealth() {
  return (
    <Card>
      <CardContent>
        <EmptyState
          tone="primary"
          icon={ServerIcon}
          title={t("overview.serverHealth.emptyTitle")}
          description={t("overview.serverHealth.emptyDesc")}
          className="py-16"
          action={
            <Button asChild>
              <Link to="/servers">
                {t("overview.serverHealth.emptyAction")}
              </Link>
            </Button>
          }
        />
      </CardContent>
    </Card>
  );
}

function ServerHealthSkeleton() {
  return (
    <div className="space-y-4" aria-hidden="true">
      <ChainKpiSkeletonGrid cells={4} />
      <Card className="gap-4">
        <CardHeader>
          <Skeleton className="h-4 w-32" />
        </CardHeader>
        <CardContent className="space-y-2">
          <Skeleton className="h-3 w-56" />
          <Skeleton className="h-[268px] w-full" />
        </CardContent>
      </Card>
      <section className="grid gap-4 xl:grid-cols-3">
        <Skeleton className="h-[360px] w-full rounded-xl xl:col-span-2" />
        <Skeleton className="h-[360px] w-full rounded-xl" />
      </section>
    </div>
  );
}
