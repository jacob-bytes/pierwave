import { useState } from "react";
import {
  InfoIcon,
  Loader2Icon,
  LogInIcon,
  LogOutIcon,
  MonitorSmartphoneIcon,
} from "lucide-react";
import { toast } from "sonner";
import { EmptyState, ListError } from "@/components/common";
import { LoginActivityList } from "@/components/me/LoginActivityList";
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
import { mergeLoginActivity } from "@/lib/loginActivity";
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

/** 把当前会话踢掉后立即跳登录页：Cookie 已由后端清除。 */
function leaveToLogin() {
  window.location.assign("/login");
}

/**
 * 用户端「登录活动」卡：活跃会话与历史登录合成一份时间线。
 *
 * 会话行代表还在线上的设备（当前设备徽章、单条退出），历史行代表已经结束
 * 的登录；与活跃会话 UA + IP 完全相同的历史行不再重复出现。列表按时间倒序，
 * 当前设备固定第一，最多 12 行并在卡内滚动。
 *
 * 状态隔离：
 * - 会话失败 → 整卡错误 + 重试（没有设备信息时不展示半份时间线）；
 * - 历史失败 → 会话行照常展示，列表底部一行小字 + 重试，不抛整卡错误；
 * - 两者都无数据 → 单条空态。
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
  const items = mergeLoginActivity(rows, history.data?.items ?? []);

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
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 pb-3 pt-4">
        <CardTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <LogInIcon
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <span className="truncate">{t("me.loginCard.title")}</span>
        </CardTitle>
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
            <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <LogOutIcon className="size-3.5" aria-hidden="true" />
          )}
          {revokeOthers.isPending
            ? t("sessions.kicking")
            : t("sessions.kickOthers")}
        </Button>
      </CardHeader>
      <CardContent className="px-4 pb-4">
        {sessions.isPending ? (
          <div className="space-y-2" aria-busy="true">
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className="h-16 w-full rounded-xl" />
            ))}
          </div>
        ) : sessions.isError ? (
          <ListError
            title={t("sessions.loadFailed")}
            message={errorText(sessions.error, t("sessions.loadError"))}
            retrying={sessions.isFetching}
            onRetry={() => void sessions.refetch()}
          />
        ) : (
          <div className="space-y-2">
            {items.length === 0 ? (
              <EmptyState
                icon={MonitorSmartphoneIcon}
                title={t("me.loginHistory.empty")}
                size="sm"
              />
            ) : (
              <LoginActivityList
                items={items}
                label={t("me.loginCard.title")}
                onRevoke={handleRevoke}
                revokingId={revoke.isPending ? revoke.variables : null}
              />
            )}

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

            {history.isError ? (
              <div
                data-slot="me-login-history-unavailable"
                title={meErrorText(history.error, t("me.loginHistory.loadError"))}
                className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-xs text-muted-foreground"
              >
                <InfoIcon className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0">
                  {t("me.loginCard.historyUnavailable")}
                </span>
                <Button
                  data-slot="me-login-history-retry"
                  variant="link"
                  size="sm"
                  className="h-auto shrink-0 px-0 text-xs"
                  disabled={history.isFetching}
                  aria-busy={history.isFetching}
                  onClick={() => void history.refetch()}
                >
                  {history.isFetching ? (
                    <Loader2Icon
                      className="size-3 animate-spin"
                      aria-hidden="true"
                    />
                  ) : null}
                  {t("common.retry")}
                </Button>
              </div>
            ) : null}
          </div>
        )}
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
