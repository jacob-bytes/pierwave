import { useState } from "react";
import { InfoIcon, Loader2Icon, LogInIcon, LogOutIcon } from "lucide-react";
import { toast } from "sonner";
import { EmptyState, ListError } from "@/components/common";
import { SessionList } from "@/components/sessions/SessionList";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type { LoginSession } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { useFocusReturn } from "@/lib/focusReturn";
import {
  LOGIN_HISTORY_VISIBLE_ROWS,
  activityTime,
  isNewIp,
  loginDeviceLabel,
  textOrDash,
} from "@/lib/meActivity";
import { meErrorText } from "@/lib/meError";
import {
  useLoginHistory,
  useRevokeOtherSessions,
  useRevokeSession,
  useSessions,
} from "@/lib/queries";
import {
  hasOtherSessions,
  otherSessionCount,
  othersKickDescription,
} from "@/lib/sessions";
import { t, useI18n } from "@/i18n";

/**
 * 两个区块的限高：卡整体控制在 ~550px 内，超出的行各自在区块内滚动。
 * 桌面略高，390 收一档，避免整页被登录信息拉长后又把单行挤窄。
 */
const DEVICES_SCROLL_HEIGHT = "max-h-[190px] sm:max-h-[210px]";
const HISTORY_SCROLL_HEIGHT = "max-h-[170px] sm:max-h-[190px]";

/** 把当前会话踢掉后立即跳登录页：Cookie 已由后端清除。 */
function leaveToLogin() {
  window.location.assign("/login");
}

/**
 * 用户端「登录」卡：当前设备（会话）+ 最近登录记录合并为一张卡。
 *
 * 两个区块各自一条查询、各自四态：会话失败只影响设备区，历史失败只影响
 * 记录区，互不拖垮；设备操作（单个退出 / 退出其他设备）始终可用。
 *
 * 设备多 / 记录多时只滚各自的列表，卡头与两个小标题始终在滚动区外；
 * 列表可键盘聚焦（`tabIndex=0`），聚焦后方向键 / PageDown 可滚动。
 */
export function LoginCard() {
  useI18n();
  const sessions = useSessions();
  const history = useLoginHistory();
  const revoke = useRevokeSession();
  const revokeOthers = useRevokeOtherSessions();
  const [confirmOthers, setConfirmOthers] = useState(false);
  const focusReturn = useFocusReturn<HTMLButtonElement>();

  const rows = sessions.data ?? [];
  const othersCount = otherSessionCount(rows);
  const hasOthers = hasOtherSessions(rows);
  const onlyCurrent =
    !sessions.isPending && !sessions.isError && rows.length > 0 && !hasOthers;
  const historyRows = (history.data?.items ?? []).slice(
    0,
    LOGIN_HISTORY_VISIBLE_ROWS,
  );

  async function handleRevoke(session: LoginSession) {
    try {
      const result = await revoke.mutateAsync(session.id);
      if (result.current) {
        toast.success(t("sessions.kickedCurrent"));
        leaveToLogin();
        return;
      }
      toast.success(t("sessions.kicked"));
    } catch (error) {
      toast.error(errorText(error, t("sessions.kickFailed")));
    }
  }

  async function handleRevokeOthers() {
    if (!hasOthers) return;
    try {
      const result = await revokeOthers.mutateAsync();
      toast.success(t("sessions.kickedOthers", { n: result.revoked }));
    } catch (error) {
      toast.error(errorText(error, t("sessions.kickFailed")));
    } finally {
      setConfirmOthers(false);
      focusReturn.restore();
    }
  }

  return (
    <Card data-slot="me-login-card" className="gap-0 py-0">
      <CardHeader className="px-4 pb-2 pt-4">
        <CardTitle className="text-sm font-medium">
          {t("me.loginCard.title")}
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4 pb-4">
        {/* 上半：当前已登录设备；动作跟在区块小标题右侧。 */}
        <section
          data-slot="me-login-devices-section"
          aria-labelledby="me-login-devices-heading"
          className="space-y-2"
        >
          <div className="flex min-h-7 items-center justify-between gap-3">
            <h3
              id="me-login-devices-heading"
              data-slot="me-login-devices-heading"
              className="min-w-0 truncate text-xs font-medium text-muted-foreground"
            >
              {t("me.loginCard.devices")}
            </h3>
            <Button
              data-slot="me-revoke-others"
              variant="outline"
              size="sm"
              className="shrink-0 whitespace-nowrap"
              disabled={!hasOthers || revokeOthers.isPending}
              title={hasOthers ? undefined : t("sessions.onlyCurrent")}
              aria-describedby={onlyCurrent ? "me-only-current" : undefined}
              onClick={(event) => {
                focusReturn.rememberFromEvent(event);
                setConfirmOthers(true);
              }}
            >
              {revokeOthers.isPending ? (
                <Loader2Icon
                  className="size-3.5 animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <LogOutIcon className="size-3.5" aria-hidden="true" />
              )}
              {revokeOthers.isPending
                ? t("sessions.kicking")
                : t("sessions.kickOthers")}
            </Button>
          </div>
          <SessionList
            sessions={rows}
            pending={sessions.isPending}
            error={sessions.isError ? sessions.error : null}
            errorText={
              sessions.isError
                ? errorText(sessions.error, t("sessions.loadError"))
                : undefined
            }
            onRetry={() => void sessions.refetch()}
            onRevoke={handleRevoke}
            revokingId={revoke.isPending ? revoke.variables : null}
            protectCurrent
            emptySize="sm"
            scrollable
            scrollClassName={DEVICES_SCROLL_HEIGHT}
            listLabel={t("me.loginCard.devices")}
          />

          {onlyCurrent ? (
            <p
              id="me-only-current"
              data-slot="me-only-current"
              className="flex items-center gap-1.5 rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
            >
              <InfoIcon className="size-3.5 shrink-0" aria-hidden="true" />
              {t("sessions.onlyCurrent")}
            </p>
          ) : null}
        </section>

        <div
          data-slot="me-login-divider"
          role="separator"
          aria-orientation="horizontal"
          className="my-3 h-px bg-border"
        />

        {/* 下半：最近 10 条登录记录；历史查询失败不进入上面的设备区。 */}
        <section
          data-slot="me-login-history-section"
          aria-labelledby="me-login-history-heading"
          className="space-y-2"
        >
          <div className="flex min-h-7 items-center justify-between gap-3">
            <h3
              id="me-login-history-heading"
              data-slot="me-login-history-heading"
              className="flex min-w-0 items-center gap-1.5 truncate text-xs font-medium text-muted-foreground"
            >
              <LogInIcon className="size-3.5 shrink-0" aria-hidden="true" />
              {t("me.loginCard.recentLogins")}
            </h3>
          </div>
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
              className="py-6"
            />
          ) : historyRows.length === 0 ? (
            <EmptyState
              icon={LogInIcon}
              title={t("me.loginHistory.empty")}
            />
          ) : (
            <ul
              data-slot="me-login-history-scroll"
              data-visible-rows={String(LOGIN_HISTORY_VISIBLE_ROWS)}
              tabIndex={0}
              aria-label={t("me.loginCard.recentLogins")}
              className={`${HISTORY_SCROLL_HEIGHT} divide-y divide-border overflow-y-auto overscroll-y-contain rounded-xl border pb-1`}
            >
              {historyRows.map((row) => {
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
        </section>
      </CardContent>

      <AlertDialog
        open={confirmOthers}
        onOpenChange={(open) => {
          if (!open && revokeOthers.isPending) return;
          setConfirmOthers(open);
          if (!open) focusReturn.restore();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <LogOutIcon className="size-5" aria-hidden="true" />
            </AlertDialogMedia>
            <AlertDialogTitle>{t("sessions.kickOthersTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {othersKickDescription(othersCount)}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revokeOthers.isPending}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              data-slot="me-revoke-others-confirm"
              variant="destructive-solid"
              disabled={revokeOthers.isPending}
              aria-busy={revokeOthers.isPending}
              onClick={(event) => {
                event.preventDefault();
                void handleRevokeOthers();
              }}
            >
              {revokeOthers.isPending ? (
                <Loader2Icon
                  className="size-4 animate-spin"
                  aria-hidden="true"
                />
              ) : null}
              {revokeOthers.isPending
                ? t("sessions.kicking")
                : t("sessions.kickOthersConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
