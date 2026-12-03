import { useI18n } from "@/i18n";
import { StatusDot } from "@/components/me/StatusDot";
import type { MeNodeStatusItem } from "@/lib/api";
import {
  formatLatency,
  formatUptime,
  nodeStatusSummary,
  nodeStatusView,
} from "@/lib/meNodeInsights";

/**
 * 节点卡顶部的状态汇总：`在线 8 / 12 · 平均延迟 55 ms`。
 *
 * 只统计 `/me/node-status` 返回的节点；没有数据时调用方不渲染这一行
 * （而不是写「在线 — / 12」）。文案本身已说明状态，颜色只是补充。
 */
export function NodeStatusSummary({
  items,
}: {
  items: readonly MeNodeStatusItem[];
}) {
  const { t } = useI18n();
  const summary = nodeStatusSummary(items);
  const latency =
    summary.averageLatencyMs === null ? "—" : `${summary.averageLatencyMs} ms`;

  return (
    <p
      data-slot="me-nodes-status-summary"
      data-online={summary.online}
      data-total={summary.total}
      className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground tabular-nums"
    >
      {t("me.nodes.status.summary", {
        online: summary.online,
        total: summary.total,
        latency,
      })}
    </p>
  );
}

/**
 * 节点磁贴的状态行：状态点 + 在线/离线 + 延迟 + 24h 可用率。
 *
 * - 状态点颜色沿用 success / destructive / muted（见 `STATUS_TONE_META`），
 *   同时始终给出可见文字与 `aria-label`，不是颜色唯一编码；
 * - 延迟 / 可用率缺失（含 `has_data = false`）显示 `—`，读屏拿到的
 *   是「延迟 无数据」，不是把一个破折号念成数字；
 * - `status` 缺失（旧后端 404 / 节点不在状态列表）时整行 `—`。
 */
export function NodeStatusRow({
  status,
}: {
  status: MeNodeStatusItem | null | undefined;
}) {
  const { t } = useI18n();
  const view = nodeStatusView(status);
  const statusText =
    view.statusKey === "online"
      ? t("me.nodes.status.online")
      : view.statusKey === "offline"
        ? t("me.nodes.status.offline")
        : "—";
  const statusLabel =
    view.statusKey === "online"
      ? t("me.nodes.status.online")
      : view.statusKey === "offline"
        ? t("me.nodes.status.offline")
        : t("me.nodes.status.unknown");
  const latencyText = formatLatency(view.latencyMs);
  const uptimeText = formatUptime(view.uptimePercent);
  const noData = t("me.nodes.status.noData");
  const latencyAria = t("me.nodes.status.latency", {
    value: view.latencyMs === null ? noData : latencyText,
  });
  const uptimeAria = t("me.nodes.status.uptime", {
    value: view.uptimePercent === null ? noData : uptimeText,
  });

  return (
    <div
      data-slot="me-node-status"
      data-tone={view.tone}
      data-has-data={
        view.latencyMs === null && view.uptimePercent === null ? "false" : "true"
      }
      className="mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border/60 pt-2 text-[11px] text-muted-foreground tabular-nums"
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <StatusDot tone={view.tone} label={statusLabel} />
        <span data-slot="me-node-status-text" className="truncate">
          {statusText}
        </span>
      </span>
      <span aria-hidden="true" className="text-muted-foreground">
        ·
      </span>
      <span title={view.latencyMs === null ? noData : latencyAria}>
        <span className="sr-only">{latencyAria}</span>
        <span data-slot="me-node-latency" aria-hidden="true">
          {latencyText}
        </span>
      </span>
      <span aria-hidden="true" className="text-muted-foreground">
        ·
      </span>
      <span title={view.uptimePercent === null ? noData : uptimeAria}>
        <span className="sr-only">{uptimeAria}</span>
        <span data-slot="me-node-uptime" aria-hidden="true">
          {uptimeText}
        </span>
      </span>
    </div>
  );
}
