import type { ReactNode } from "react";
import { TriangleAlertIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type { ChainTemplate, MeForwardServer } from "@/lib/api";
import { meErrorText } from "@/lib/meError";
import {
  previewNames,
  protocolCounts,
  resolveForwardServers,
} from "@/lib/meResources";
import { useMeShellSummary } from "@/lib/meShell";
import { protocolLabel } from "@/lib/protocols";
import { useMyChainTemplates, useMyForwards } from "@/lib/queries";
import { useI18n } from "@/i18n";

/**
 * 一块资源的「加载失败」行：只占一行，给一句原因与重试。
 *
 * 资源卡在三块里只替换失败的那一块，节点（来自已加载的 summary）照常显示。
 */
function ResourceError({
  title,
  retrying,
  onRetry,
}: {
  title: string;
  retrying: boolean;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  // 资源卡里三块并排，不能塞一个整块 ListError；但语义与操作必须一致：
  // role="alert" + 一句可读原因（视觉截断，读屏完整）+ 唯一的「重试」按钮。
  return (
    <div
      role="alert"
      data-slot="me-resource-error"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
    >
      <TriangleAlertIcon
        className="size-3.5 shrink-0 text-destructive"
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1 truncate" title={title}>
        {t("me.resources.loadFailed")}
      </span>
      <span className="sr-only">{title}</span>
      <Button
        type="button"
        variant="link"
        size="sm"
        className="h-auto p-0 text-xs"
        disabled={retrying}
        aria-busy={retrying}
        onClick={onRetry}
      >
        {t("common.retry")}
      </Button>
    </div>
  );
}

/** 协议分布 chip：`VLESS 3`，数量为聚合后的真实节点数。 */
function ProtocolChip({ protocol, count }: { protocol: string; count: number }) {
  const label = protocolLabel(protocol);
  return (
    <Badge
      data-slot="me-resource-protocol"
      data-protocol={protocol}
      data-count={count}
      aria-label={`${label} ${count}`}
      variant="outline"
      className="h-5 gap-1 px-1.5 type-micro font-normal text-muted-foreground"
    >
      {label}
      <span className="tabular-nums text-foreground/80">{count}</span>
    </Badge>
  );
}

/**
 * 名字预览：最多 3 个 + `+N`。
 *
 * 用文案分隔符连接，`+N` 独立成一个 chip，名字过长时只截断名字
 * （`title` 保留全量），`+N` 不会被一起裁掉。
 */
function NameList({
  names,
  more,
  separator,
  moreLabel,
}: {
  names: string[];
  more: number;
  separator: string;
  moreLabel: string;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
      <span className="min-w-0 max-w-full truncate" title={names.join(separator)}>
        {names.join(separator)}
      </span>
      {more > 0 ? (
        <span
          data-slot="me-resource-more"
          className="shrink-0 rounded-full border border-border px-1.5 type-micro tabular-nums"
        >
          {moreLabel}
        </span>
      ) : null}
    </div>
  );
}

function ResourceLabel({ children }: { children: ReactNode }) {
  return (
    <span className="text-xs text-muted-foreground">{children}</span>
  );
}

function ResourceValue({
  slot,
  children,
}: {
  slot: string;
  children: ReactNode;
}) {
  return (
    <span
      data-slot={slot}
      className="text-sm font-medium tabular-nums text-foreground"
    >
      {children}
    </span>
  );
}

/**
 * 资源概览卡：与「近 7 天用量」并排，底部对齐。
 *
 * 三块都来自真实接口，没有在线 / 离线这类用户端拿不到的状态：
 * - 可用节点数 + 协议分布；
 * - 可转发服务器数 + 最多 3 个名字（`已授权` 是授权事实，不是运行状态）；
 * - 转发链模板数 + 最多 3 个名字 + 配额。
 */
export function MeResourcesCard() {
  const { t } = useI18n();
  const summary = useMeShellSummary();
  const forwards = useMyForwards();
  const templates = useMyChainTemplates();

  const nodes = summary.nodes ?? [];
  const protocolList = protocolCounts(nodes);

  // `forward_servers` 存在（含空数组）就以 summary 为准；只有旧后端没这个
  // 字段时才等 /me/forwards 的回落值。
  const hasSummaryServers = Array.isArray(summary.forward_servers);
  const servers: MeForwardServer[] = resolveForwardServers(
    summary.forward_servers,
    forwards.data,
  );
  const serversPending = !hasSummaryServers && forwards.isPending;
  const serversError = !hasSummaryServers && forwards.isError;
  const serverPreview = previewNames(servers);

  const templateItems: ChainTemplate[] = templates.data?.items ?? [];
  const templatePreview = previewNames(templateItems);
  const templateQuota = templates.data?.quota?.limit ?? null;

  const separator = t("common.listSeparator");

  return (
    <Card data-slot="me-resources-card" className="h-full gap-4">
      <CardHeader className="flex min-h-7 flex-row items-center">
        <CardTitle className="text-sm font-medium">
          {t("me.resources.title")}
        </CardTitle>
      </CardHeader>

      <CardContent className="flex flex-1 flex-col">
        <div className="flex flex-1 flex-col divide-y divide-border/60">
          <section
            data-slot="me-resource-block"
            data-resource="nodes"
            className="flex min-w-0 flex-1 flex-col justify-center gap-1.5 py-3 first:pt-0 last:pb-0"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <ResourceLabel>{t("me.resources.nodes")}</ResourceLabel>
              <ResourceValue slot="me-resource-nodes-count">
                {nodes.length === 0
                  ? "—"
                  : t(
                      nodes.length === 1
                        ? "me.resources.nodesValueOne"
                        : "me.resources.nodesValue",
                      { n: nodes.length },
                    )}
              </ResourceValue>
            </div>

            {nodes.length === 0 ? (
              <p
                data-slot="me-resource-nodes-empty"
                className="text-xs text-muted-foreground"
              >
                {t("me.resources.nodesEmpty")}
              </p>
            ) : (
              <div
                data-slot="me-resource-protocols"
                className="flex flex-wrap items-center gap-1.5"
              >
                {protocolList.map((item) => (
                  <ProtocolChip
                    key={item.protocol}
                    protocol={item.protocol}
                    count={item.count}
                  />
                ))}
              </div>
            )}
          </section>

          <section
            data-slot="me-resource-block"
            data-resource="forwards"
            className="flex min-w-0 flex-1 flex-col justify-center gap-1.5 py-3 first:pt-0 last:pb-0"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <ResourceLabel>{t("me.resources.forwards")}</ResourceLabel>
              {serversPending ? (
                <Skeleton className="h-4 w-14" />
              ) : serversError ? (
                <ResourceValue slot="me-resource-forward-count">—</ResourceValue>
              ) : servers.length === 0 ? (
                <ResourceValue slot="me-resource-forward-count">
                  {t("me.resources.forwardsEmpty")}
                </ResourceValue>
              ) : (
                <span className="flex items-center gap-1.5">
                  <ResourceValue slot="me-resource-forward-count">
                    {t(
                      servers.length === 1
                        ? "me.resources.forwardsValueOne"
                        : "me.resources.forwardsValue",
                      { n: servers.length },
                    )}
                  </ResourceValue>
                  <Badge
                    data-slot="me-resource-forwards-authorized"
                    variant="secondary"
                    className="h-5 px-1.5 type-micro font-normal"
                  >
                    {t("me.resources.authorized")}
                  </Badge>
                </span>
              )}
            </div>

            {serversPending ? (
              <Skeleton className="h-4 w-40" />
            ) : serversError ? (
              <ResourceError
                title={meErrorText(forwards.error, t("me.resources.loadFailed"))}
                retrying={forwards.isFetching}
                onRetry={() => void forwards.refetch()}
              />
            ) : servers.length > 0 ? (
              <div data-slot="me-resource-forward-names">
                <NameList
                  names={serverPreview.names}
                  more={serverPreview.more}
                  separator={separator}
                  moreLabel={t("me.resources.more", { n: serverPreview.more })}
                />
              </div>
            ) : null}
          </section>

          <section
            data-slot="me-resource-block"
            data-resource="templates"
            className="flex min-w-0 flex-1 flex-col justify-center gap-1.5 py-3 first:pt-0 last:pb-0"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <ResourceLabel>{t("me.resources.templates")}</ResourceLabel>
              {templates.isPending ? (
                <Skeleton className="h-4 w-14" />
              ) : templates.isError ? (
                <ResourceValue slot="me-resource-template-count">—</ResourceValue>
              ) : templateItems.length === 0 ? (
                <ResourceValue slot="me-resource-template-count">
                  {t("me.resources.templatesEmpty")}
                </ResourceValue>
              ) : (
                <ResourceValue slot="me-resource-template-count">
                  {t(
                    templateItems.length === 1
                      ? "me.resources.templatesValueOne"
                      : "me.resources.templatesValue",
                    { n: templateItems.length },
                  )}
                </ResourceValue>
              )}
            </div>

            {templates.isPending ? (
              <Skeleton className="h-4 w-40" />
            ) : templates.isError ? (
              <ResourceError
                title={meErrorText(templates.error, t("me.resources.loadFailed"))}
                retrying={templates.isFetching}
                onRetry={() => void templates.refetch()}
              />
            ) : templateItems.length > 0 ? (
              <>
                <div data-slot="me-resource-template-names">
                  <NameList
                    names={templatePreview.names}
                    more={templatePreview.more}
                    separator={separator}
                    moreLabel={t("me.resources.more", {
                      n: templatePreview.more,
                    })}
                  />
                </div>
                {templateQuota !== null ? (
                  <p
                    data-slot="me-resource-template-quota"
                    className="text-xs text-muted-foreground tabular-nums"
                  >
                    {t("me.resources.quota", { limit: templateQuota })}
                  </p>
                ) : null}
              </>
            ) : null}
          </section>
        </div>
      </CardContent>
    </Card>
  );
}
