import { ActivityIcon } from "lucide-react";
import { EmptyState, ListError } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  activityTime,
  isNewClient,
  subscriptionClientKey,
  textOrDash,
} from "@/lib/meActivity";
import { meErrorText } from "@/lib/meError";
import { useSubscriptionFetches } from "@/lib/queries";
import { t, useI18n } from "@/i18n";

/**
 * 订阅动态卡：最近一次拉取时间 + 最近 50 条拉取记录（首屏约 5 行，其余滚动）。
 *
 * 「新客户端」只在后端给出 `is_new_client === true` 时出现，不做任何本地
 * 推断；标记的 `title` 解释「第一次从这个客户端拉取」，避免被读成「新设备」。
 * IP / 客户端 / 时间全部允许换行或截断，390 下不撑破卡片。
 */
export function SubscriptionActivityCard() {
  useI18n();
  const fetches = useSubscriptionFetches();
  const items = fetches.data?.items ?? [];
  const lastFetchedAt =
    fetches.data?.last_fetched_at ?? items[0]?.fetched_at ?? null;
  const lastFetched = lastFetchedAt === null ? null : activityTime(lastFetchedAt);

  return (
    <Card data-slot="me-subscription-activity-card" className="gap-4">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <CardTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <ActivityIcon
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <span className="truncate">{t("me.subscription.activity.title")}</span>
        </CardTitle>
        {lastFetched ? (
          <p
            data-slot="me-subscription-activity-last-fetch"
            className="min-w-0 shrink text-end text-xs text-muted-foreground"
            title={lastFetched.absolute}
          >
            {t("me.subscription.activity.lastFetched", {
              time: lastFetched.relative,
            })}
          </p>
        ) : null}
      </CardHeader>
      <CardContent>
        {fetches.isPending ? (
          <div className="space-y-2" aria-busy="true">
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className="h-12 w-full rounded-lg" />
            ))}
          </div>
        ) : fetches.isError ? (
          <ListError
            title={t("me.subscription.activity.loadFailed")}
            message={meErrorText(
              fetches.error,
              t("me.subscription.activity.loadError"),
            )}
            retrying={fetches.isFetching}
            onRetry={() => void fetches.refetch()}
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon={ActivityIcon}
            title={t("me.subscription.activity.empty")}
          />
        ) : (
          /*
           * 限高滚动：约 5 行可见，更早的记录在卡内滚动；卡头留在滚动区外。
           * tabIndex 让键盘也能滚动（方向键 / PageDown），焦点环走统一规则。
           */
          <ul
            data-slot="me-subscription-activity-scroll"
            data-visible-rows="5"
            tabIndex={0}
            aria-label={t("me.subscription.activity.title")}
            className="max-h-[320px] divide-y divide-border overflow-y-auto overscroll-y-contain rounded-xl border pb-1"
          >
            {items.map((item) => {
              const time = activityTime(item.fetched_at);
              return (
                <li
                  key={item.id}
                  data-slot="me-subscription-fetch-row"
                  data-new-client={isNewClient(item.is_new_client) ? "true" : undefined}
                  className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 px-3 py-2.5"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <Badge
                        data-slot="me-subscription-fetch-client"
                        data-client={item.client}
                        variant="outline"
                        className="h-5 border-border bg-muted/40 font-normal text-muted-foreground"
                      >
                        {t(subscriptionClientKey(item.client))}
                      </Badge>
                      {isNewClient(item.is_new_client) ? (
                        <Badge
                          data-slot="me-subscription-fetch-new-client"
                          variant="outline"
                          title={t("me.subscription.activity.newClientTitle")}
                          className="h-5 border-warning/30 bg-warning/10 font-normal text-warning"
                        >
                          {t("me.subscription.activity.newClient")}
                        </Badge>
                      ) : null}
                    </div>
                    <p
                      data-slot="me-subscription-fetch-ip"
                      className="truncate font-mono type-micro text-muted-foreground"
                      title={item.ip ?? t("sessions.unknownIp")}
                    >
                      {textOrDash(item.ip)}
                    </p>
                  </div>
                  <time
                    data-slot="me-subscription-fetch-time"
                    dateTime={new Date(item.fetched_at * 1000).toISOString()}
                    title={time.absolute}
                    className="shrink-0 text-xs text-muted-foreground tabular-nums"
                  >
                    {time.relative}
                  </time>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
