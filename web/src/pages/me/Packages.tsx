import { useApplyPendingWatcher } from "@/lib/useApplyPendingWatcher";
import { ApplyPendingNotice } from "@/components/servers/ApplyPendingWatcher";
import { Fragment, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { UseQueryResult } from "@tanstack/react-query";
import {
  HistoryIcon,
  PackageIcon,
  ShieldCheckIcon,
  ShoppingBagIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { UsageBar } from "@/components/UsageBar";
import { meErrorText } from "@/lib/meError";
import { useMeShellSummary } from "@/lib/meShell";
import { MeNumber } from "@/components/me/MeNumber";
import { MeStatusBadge } from "@/components/me/MeStatus";
import { ContactAdminText } from "@/components/me/ContactAdminLink";
import { EmptyState, ListError } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type { EnforcementEvent, UserPackageView } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import { eventReasonLabels } from "@/lib/meEvents";
import { useMeEvents, useMeStore } from "@/lib/queries";
import { packagePurchaseCta } from "@/lib/store";
import {
  formatAbsoluteTime,
  formatDate,
  formatRelativeTime,
} from "@/lib/time";
import { cn } from "@/lib/utils";
import { useI18n, t } from "@/i18n";

/** 后端上限 200；一次取 50 条足够覆盖「最近事件」，卡内滚动而不是拉长页面。 */
const EVENTS_LIMIT = 50;

function PackageQuota({ instance }: { instance: UserPackageView }) {
  return instance.quota_bytes === null
    ? t("me.packagesPage.unlimited")
    : formatBytes(instance.quota_bytes, { zeroAsUnlimited: true });
}

/** 当前套餐：名称 / 状态 / 用量进度条 / 到期与重置。 */
function PackageRow({ instance }: { instance: UserPackageView }) {
  useI18n();

  return (
    <li className="space-y-2.5 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="truncate text-sm font-medium">
          {instance.package_name}
        </span>
        <MeStatusBadge status={instance.status} />
        {instance.node_ratio !== 1 ? (
          <Badge
            variant="secondary"
            className="w-fit shrink-0 type-micro font-normal text-muted-foreground"
          >
            {t("me.package.ratio", { ratio: instance.node_ratio })}
          </Badge>
        ) : null}
      </div>
      <UsageBar
        usedBytes={instance.used_bytes}
        quotaBytes={instance.quota_bytes}
        zeroAsUnlimited
        emphasis
        label={t("me.packagesPage.usage")}
      />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>
          {t("me.package.expires")}{" "}
          <span className="text-foreground/80">
            {instance.expires_at
              ? formatDate(instance.expires_at)
              : t("common.longTermValid")}
          </span>
        </span>
        <span>
          {t("me.package.reset")}{" "}
          <span className="text-foreground/80">
            {instance.reset_day === null
              ? t("me.package.noReset")
              : t("me.package.resetMonthly", { day: instance.reset_day })}
          </span>
        </span>
      </div>
    </li>
  );
}

/**
 * 历史套餐：过期实例收进左栏下方的时间线，保留到期日与已用 / 额度；
 * 不再单独占一张大卡，也不与当前套餐抢进度条的位置。
 */
function HistoryRow({
  instance,
  last,
}: {
  instance: UserPackageView;
  last: boolean;
}) {
  useI18n();

  return (
    <li className="relative pb-3 pl-4 last:pb-0">
      <span
        aria-hidden="true"
        className="absolute left-0 top-1.5 size-1.5 rounded-full bg-muted-foreground/40"
      />
      {last ? null : (
        <span
          aria-hidden="true"
          className="absolute bottom-0 left-[2.5px] top-4 w-px bg-border"
        />
      )}
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-medium">
              {instance.package_name}
            </span>
            <MeStatusBadge status={instance.status} />
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t("me.package.expires")}{" "}
            <span className="text-foreground/80">
              {instance.expires_at
                ? formatDate(instance.expires_at)
                : t("common.longTermValid")}
            </span>
          </p>
        </div>
        <span className="flex shrink-0 flex-wrap items-baseline gap-x-1.5">
          <MeNumber text={formatBytes(instance.used_bytes)} />
          <span className="text-xs font-normal tracking-normal text-muted-foreground">
            / <PackageQuota instance={instance} />
          </span>
        </span>
      </div>
    </li>
  );
}

/** 左栏的套餐分组卡：标题 + 数量徽章 + 行。 */
function PackageListCard({
  titleKey,
  count,
  instances,
  empty,
  row,
}: {
  titleKey: string;
  count: number;
  instances: UserPackageView[];
  empty: ReactNode;
  row: (instance: UserPackageView, last: boolean) => ReactNode;
}) {
  useI18n();
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm font-medium">
          <PackageIcon className="size-4 text-muted-foreground" aria-hidden="true" />
          {t(titleKey)}
        </CardTitle>
        <CardAction>
          <Badge
            variant="secondary"
            className="type-micro font-normal text-muted-foreground tabular-nums"
          >
            {t(
              count === 1 ? "me.packagesValueOne" : "me.packagesValue",
              { n: count },
            )}
          </Badge>
        </CardAction>
      </CardHeader>
      <CardContent>
        {instances.length === 0 ? (
          empty
        ) : (
          <ul className="divide-y divide-border">
            {instances.map((instance, index) => (
              <Fragment key={instance.id}>
                {row(instance, index === instances.length - 1)}
              </Fragment>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** 事件时间线：一条竖线串起断流 / 恢复，时间倒序。 */
function EventRow({
  event,
  last,
}: {
  event: EnforcementEvent;
  last: boolean;
}) {
  useI18n();
  const removed = event.kind === "removed";
  // 「恢复」事件的 recovered 码不再重复成第二个标签。
  const reasons = eventReasonLabels(event.reason, event.kind, t);

  return (
    <li className="relative flex items-start gap-3 pb-4 last:pb-0">
      {last ? null : (
        <span
          aria-hidden="true"
          className="absolute bottom-0 left-3.5 top-8 w-px bg-border"
        />
      )}
      <div
        className={cn(
          "relative z-10 mt-0.5 grid size-7 shrink-0 place-items-center rounded-full ring-4 ring-card",
          removed
            ? "bg-destructive/10 text-destructive"
            : "bg-success/5 text-success dark:bg-primary/10 dark:text-primary",
        )}
      >
        {removed ? (
          <TriangleAlertIcon className="size-3.5" aria-hidden="true" />
        ) : (
          <ShieldCheckIcon className="size-3.5" aria-hidden="true" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">
            {t(removed ? "me.events.kind.removed" : "me.events.kind.restored")}
          </span>
          {reasons.length > 0 ? (
            <Badge
              variant="outline"
              className="border-transparent bg-muted type-micro font-normal text-muted-foreground"
            >
              {reasons.join(" · ")}
            </Badge>
          ) : null}
        </div>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">
          {t("me.events.server", { name: event.server_name || "—" })}
        </p>
      </div>
      <time
        className="shrink-0 whitespace-nowrap text-xs text-muted-foreground"
        dateTime={new Date(event.created_at * 1_000).toISOString()}
        title={formatAbsoluteTime(event.created_at)}
      >
        {formatRelativeTime(event.created_at)}
      </time>
    </li>
  );
}

function EventsCard({
  events,
}: {
  events: UseQueryResult<EnforcementEvent[]>;
}) {
  useI18n();
  const count = events.data?.length ?? 0;
  // 两栏布局时卡片由左栏高度决定，事件列表在卡内滚动；390 单列没有高度约束，
  // 同一份 flex 结构会自然撑开（overflow 不触发），不需要另写一套移动端结构。
  return (
    <Card className="flex h-full flex-col gap-4 lg:absolute lg:inset-0">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm font-medium">
          <HistoryIcon className="size-4 text-muted-foreground" aria-hidden="true" />
          {t("me.events.title")}
        </CardTitle>
        {!events.isPending && !events.isError && count > 0 ? (
          <CardAction>
            <Badge
              variant="secondary"
              className="type-micro font-normal text-muted-foreground tabular-nums"
            >
              {t("me.events.recentCount", { n: count })}
            </Badge>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="flex min-h-0 flex-1 flex-col">
        <div
          data-slot="me-events-scroll"
          className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden"
        >
          {events.isPending ? (
            <div className="space-y-3">
              {[0, 1, 2].map((index) => (
                <Skeleton key={index} className="h-10 w-full" />
              ))}
            </div>
          ) : events.isError ? (
            <ListError
              title={t("me.events.loadFailed")}
              message={meErrorText(events.error, t("me.events.loadError"))}
              retrying={events.isFetching}
              onRetry={() => void events.refetch()}
            />
          ) : count > 0 ? (
            <ol data-slot="event-timeline">
              {(events.data ?? []).map((event, index, list) => (
                <EventRow
                  key={event.id}
                  event={event}
                  last={index === list.length - 1}
                />
              ))}
            </ol>
          ) : (
            <EmptyState icon={HistoryIcon} title={t("me.events.empty")} />
          )}
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * 套餐：左栏当前实例（用量进度条 / 到期 / 历史），右栏断流恢复事件。
 * 两栏在 `lg` 起并排，390 单列堆叠；从未开通套餐时仍只留一张页面级空态。
 */
export default function MePackagesPage() {
  useI18n();
  const applyWatch = useApplyPendingWatcher();
  const summary = useMeShellSummary();
  // 空态下一步：商店有可购套餐时引导去 /store，否则联系管理员。
  const store = useMeStore();
  const storeCta = packagePurchaseCta(store.data?.packages) === "store";
  const emptyDescription = storeCta ? (
    t("me.packagesPage.emptyStoreDesc")
  ) : (
    <ContactAdminText text={t("me.emptyPackagesDesc")} />
  );
  const emptyAction = storeCta ? (
    <Button asChild variant="outline" size="sm">
      <Link to="/store">
        <ShoppingBagIcon className="size-3.5" aria-hidden="true" />
        {t("me.packagesPage.goStore")}
      </Link>
    </Button>
  ) : undefined;

  // 后端 `packages` 含生效中与已结束的实例；过期才算历史。
  const instances = summary.packages ?? [];
  const current = instances.filter((item) => item.status !== "expired");
  const history = instances.filter((item) => item.status === "expired");
  const hasInstances = instances.length > 0;
  // 没有任何套餐时，事件区整块不渲染；也就不必为它发请求。
  const events = useMeEvents(hasInstances ? EVENTS_LIMIT : 0);

  return (
    <>
      <ApplyPendingNotice watcher={applyWatch} />
      {/* 移动端底部导航没有商店入口：在套餐页放一个常驻可见的商店入口。 */}
      <div
        data-slot="me-packages-store-entry"
        className="flex items-center justify-end"
      >
        <Button asChild variant="outline" size="sm">
          <Link to="/store">
            <ShoppingBagIcon className="size-3.5" aria-hidden="true" />
            {t("me.packagesPage.goStore")}
          </Link>
        </Button>
      </div>
      <div
        data-slot="me-packages-grid"
        className={cn(
          "grid items-stretch gap-4",
          hasInstances && "lg:grid-cols-2",
        )}
      >
        <div className="min-w-0 space-y-4">
        {hasInstances ? (
          <>
            <PackageListCard
              titleKey="me.packagesPage.current"
              count={current.length}
              instances={current}
              empty={
                <EmptyState
                  icon={PackageIcon}
                  title={t("me.packagesPage.currentEmpty")}
                  description={emptyDescription}
                  action={emptyAction}
                />
              }
              row={(instance) => <PackageRow instance={instance} />}
            />
            {/*
             * 历史区永远保留，但空的时候只给一行提示：
             * 「暂无历史套餐」不值得占用一张卡片的高度。
             */}
            {history.length > 0 ? (
              <PackageListCard
                titleKey="me.packagesPage.history"
                count={history.length}
                instances={history}
                empty={null}
                row={(instance, last) => (
                  <HistoryRow instance={instance} last={last} />
                )}
              />
            ) : (
              <Card className="gap-0 py-2.5">
                <CardContent className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                  <HistoryIcon
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span className="font-medium">
                    {t("me.packagesPage.history")}
                  </span>
                  <span className="text-muted-foreground">
                    {t("me.packagesPage.historyEmptyLine")}
                  </span>
                </CardContent>
              </Card>
            )}
          </>
        ) : (
          // 从未开通过套餐：只留一张页面级空态（含联系管理员指引），
          // 历史与事件区都不渲染，避免连续空卡占掉半屏。
          <Card>
            <CardContent>
              <EmptyState
                icon={PackageIcon}
                title={t("me.emptyPackages")}
                description={emptyDescription}
                action={emptyAction}
              />
            </CardContent>
          </Card>
        )}
      </div>
        {hasInstances ? (
          <div className="relative min-w-0 lg:min-h-0">
            <EventsCard events={events} />
          </div>
        ) : null}
      </div>
    </>
  );
}
