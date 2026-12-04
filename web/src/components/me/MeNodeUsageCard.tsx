import { ChartColumnIcon } from "lucide-react";
import { EmptyState, ListError } from "@/components/common";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { formatBytes } from "@/lib/format";
import { meErrorText } from "@/lib/meError";
import {
  NODE_USAGE_TOP,
  nodeUsageBytes,
  nodeUsageName,
  nodeUsageOutOfScope,
  nodeUsageSharePercent,
  nodeUsageState,
  topNodeUsage,
} from "@/lib/meNodeInsights";
import { useMeNodeUsage } from "@/lib/queries";
import { useI18n } from "@/i18n";

/** 按节点用量固定近 7 天，与概览套餐卡的日均窗口一致。 */
const NODE_USAGE_DAYS = 7;

/**
 * 概览的「近 7 天节点用量」小卡。
 *
 * 位置选择：放在「流量用量 + 资源概览」两栏行**下方**，而不是塞进资源卡。
 * 资源卡与流量卡同高、底边对齐，再加一块 Top 5 会把两栏行撑高、让流量图
 * 下方留出大片空白；这里用横向 5 列（390 单列）的短卡，保持「一小条」
 * 而不是又一张长卡。后端 `node_deleted = true` 的历史行显示「已删除」。
 * `in_scope = false` 的行（当前套餐不再覆盖）显示一个低调的「已失效」徽章，
 * 历史用量与占比照常展示。被删除的节点后端也会给 `in_scope = false`，两者
 * 语义重复，所以这里按 `nodeUsageState` 只保留「已删除」一个标记。
 */
export function MeNodeUsageCard() {
  const { t } = useI18n();
  const usage = useMeNodeUsage(NODE_USAGE_DAYS);

  // 旧后端没有该接口（404 → data = null）：整张卡不渲染，概览保持原样。
  if (usage.isSuccess && usage.data === null) return null;

  const items = usage.data?.items ?? [];
  const rows = topNodeUsage(items);
  const totalBytes = items.reduce(
    (sum, item) => sum + (nodeUsageBytes(item) ?? 0),
    0,
  );
  const empty = usage.isSuccess && (rows.length === 0 || totalBytes <= 0);
  const loading = usage.isPending && !usage.data;

  return (
    <Card data-slot="me-node-usage-card" className="gap-3">
      <CardHeader className="flex min-h-7 flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle className="flex items-center gap-2 text-sm font-medium">
          <ChartColumnIcon
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          {t("me.nodeUsage.title")}
        </CardTitle>
        <span
          data-slot="me-node-usage-top"
          className="text-xs text-muted-foreground tabular-nums"
        >
          {t("me.nodeUsage.top", { n: NODE_USAGE_TOP })}
        </span>
      </CardHeader>

      <CardContent aria-busy={loading}>
        {loading ? (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {Array.from({ length: NODE_USAGE_TOP }, (_, index) => (
              <Skeleton key={index} className="h-10 w-full" />
            ))}
          </div>
        ) : usage.isError ? (
          <ListError
            title={t("me.nodeUsage.loadFailed")}
            message={meErrorText(usage.error, t("me.nodeUsage.loadError"))}
            retrying={usage.isFetching}
            onRetry={() => void usage.refetch()}
          />
        ) : empty ? (
          <EmptyState
            icon={ChartColumnIcon}
            title={t("me.nodeUsage.empty")}
            size="sm"
          />
        ) : (
          <ul
            data-slot="me-node-usage-list"
            className="grid min-w-0 gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-5"
          >
            {rows.map((item, index) => {
              const bytes = nodeUsageBytes(item);
              const bytesText = bytes === null ? "—" : formatBytes(bytes);
              const percent = nodeUsageSharePercent(item, totalBytes);
              const percentLabel = Math.round(percent);
              const name = nodeUsageName(item, t("me.nodeUsage.deleted"));
              const state = nodeUsageState(item);
              const outOfScope = nodeUsageOutOfScope(item);
              const shareLabel = t("me.nodeUsage.shareAria", {
                name,
                bytes: bytesText,
                percent: percentLabel,
              });

              return (
                <li
                  key={`${item.node_id ?? "deleted"}-${index}`}
                  data-slot="me-node-usage-row"
                  data-deleted={item.node_deleted ? "true" : "false"}
                  data-scope={outOfScope ? "out" : "in"}
                  data-status={state}
                  className="min-w-0"
                >
                  <div className="flex min-w-0 items-baseline justify-between gap-2">
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span
                        data-slot="me-node-usage-name"
                        className="min-w-0 truncate text-xs text-foreground/90"
                        title={name}
                      >
                        {name}
                      </span>
                      {state === "out" ? (
                        <span
                          data-slot="me-node-usage-scope"
                          title={t("me.nodeUsage.outOfScopeHint")}
                          className="shrink-0 rounded-[4px] border border-border/70 px-1 py-px text-[11px] leading-[14px] font-normal text-muted-foreground"
                        >
                          {t("me.nodeUsage.outOfScope")}
                        </span>
                      ) : null}
                    </span>
                    <span
                      data-slot="me-node-usage-metric"
                      className="shrink-0 text-[11px] text-muted-foreground tabular-nums"
                    >
                      {bytesText} · {percentLabel}%
                    </span>
                  </div>
                  <div
                    data-slot="me-node-usage-bar"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percentLabel}
                    aria-label={shareLabel}
                    className="mt-1.5 h-1.5 min-w-0 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className="h-full rounded-full bg-primary"
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
