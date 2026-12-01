import { LogInIcon } from "lucide-react";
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
  LOGIN_HISTORY_VISIBLE_ROWS,
  activityTime,
  isNewIp,
  loginDeviceLabel,
  textOrDash,
} from "@/lib/meActivity";
import { meErrorText } from "@/lib/meError";
import { useLoginHistory } from "@/lib/queries";
import { t, useI18n } from "@/i18n";

/**
 * 登录记录卡：最近 10 次成功登录（浏览器 · OS、IP、时间、新 IP 标记）。
 *
 * `browser` / `os` 缺失时统一显示 `—`；「新 IP」只在后端
 * `is_new_ip === true` 时出现，`title` 解释「第一次从这个 IP 登录」。
 * 列表限高滚动，卡头始终在滚动区外；390 下允许换行，不产生横向溢出。
 */
export function LoginHistoryCard() {
  useI18n();
  const history = useLoginHistory();
  const rows = (history.data?.items ?? []).slice(
    0,
    LOGIN_HISTORY_VISIBLE_ROWS,
  );

  return (
    <Card data-slot="me-login-history-card" className="gap-4">
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <CardTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <LogInIcon
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <span className="truncate">{t("me.loginHistory.title")}</span>
        </CardTitle>
      </CardHeader>
      <CardContent>
        {history.isPending ? (
          <div className="space-y-2" aria-busy="true">
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className="h-12 w-full rounded-lg" />
            ))}
          </div>
        ) : history.isError ? (
          <ListError
            title={t("me.loginHistory.loadFailed")}
            message={meErrorText(
              history.error,
              t("me.loginHistory.loadError"),
            )}
            retrying={history.isFetching}
            onRetry={() => void history.refetch()}
          />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={LogInIcon}
            title={t("me.loginHistory.empty")}
          />
        ) : (
          <ul
            data-slot="me-login-history-scroll"
            data-visible-rows={String(LOGIN_HISTORY_VISIBLE_ROWS)}
            tabIndex={0}
            aria-label={t("me.loginHistory.title")}
            className="max-h-[360px] divide-y divide-border overflow-y-auto overscroll-y-contain rounded-xl border pb-1 sm:max-h-[400px]"
          >
            {rows.map((row) => {
              const time = activityTime(row.at);
              return (
                <li
                  key={row.id}
                  data-slot="me-login-history-row"
                  data-new-ip={isNewIp(row.is_new_ip) ? "true" : undefined}
                  className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 px-3 py-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span
                        className="min-w-0 break-words text-sm font-medium"
                        title={row.user_agent ?? undefined}
                      >
                        {loginDeviceLabel(row.browser, row.os)}
                      </span>
                      {isNewIp(row.is_new_ip) ? (
                        <Badge
                          data-slot="me-login-history-new-ip"
                          variant="outline"
                          title={t("me.loginHistory.newIpTitle")}
                          className="h-5 border-warning/30 bg-warning/10 font-normal text-warning"
                        >
                          {t("me.loginHistory.newIp")}
                        </Badge>
                      ) : null}
                    </div>
                    <p
                      data-slot="me-login-history-ip"
                      className="truncate font-mono type-micro text-muted-foreground"
                      title={row.ip ?? t("sessions.unknownIp")}
                    >
                      {textOrDash(row.ip)}
                    </p>
                  </div>
                  <time
                    data-slot="me-login-history-time"
                    dateTime={new Date(row.at * 1000).toISOString()}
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
