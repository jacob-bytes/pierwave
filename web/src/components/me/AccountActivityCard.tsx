import { useRef, useState } from "react";
import {
  ActivityIcon,
  InfoIcon,
  Loader2Icon,
  MonitorSmartphoneIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { toast } from "sonner";
import { EmptyState, ListError } from "@/components/common";
import { AccountActivityList } from "@/components/me/AccountActivityList";
import { ResetSubscriptionDialog } from "@/components/me/ResetSubscriptionDialog";
import { SubscriptionAlertBar } from "@/components/me/SubscriptionAlertBar";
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
import {
  ACCOUNT_ACTIVITY_LIMIT,
  accountActivityViewState,
  mergeAccountActivity,
} from "@/lib/accountActivity";
import { errorText } from "@/lib/errors";
import { useFocusReturn } from "@/lib/focusReturn";
import { meErrorText } from "@/lib/meError";
import {
  LOGIN_HISTORY_LIMIT,
  SUBSCRIPTION_FETCHES_LIMIT,
} from "@/lib/meActivity";
import {
  OneClickProtectError,
} from "@/lib/oneClickProtect";
import {
  useLoginHistory,
  useMeEvents,
  useOneClickProtect,
  useRevokeSession,
  useSessions,
  useSubscriptionAlert,
  useSubscriptionFetches,
} from "@/lib/queries";
import { hasOtherSessions } from "@/lib/sessions";
import {
  dismissSubscriptionAlertForSession,
  isSubscriptionAlertDismissed,
  isSubscriptionAlertSuspected,
} from "@/lib/subscriptionAlert";
import { t, useI18n } from "@/i18n";

/** 把当前会话踢掉后立即跳登录页：Cookie 已由后端清除。 */
function leaveToLogin() {
  window.location.assign("/login");
}

function protectErrorMessage(error: unknown): string {
  if (error instanceof OneClickProtectError) {
    const reason = errorText(
      error.reason,
      t("me.accountActivity.protect.stepFailed"),
    );
    return error.step === "revoke"
      ? t("me.accountActivity.protect.revokeFailed", { error: reason })
      : t("me.accountActivity.protect.resetFailed", { error: reason });
  }
  return errorText(error, t("me.accountActivity.protect.failed"));
}

interface AccountActivityCardProps {
  /** 当前账号名，仅用于重置订阅后的成功 toast。 */
  username: string;
}

/**
 * 概览的「账户动态」卡：登录、订阅拉取、断流 / 恢复合并成一条时间线。
 *
 * 卡头只有一个危险动作「一键防护」：确认后先退出其他设备、再重置订阅链接；
 * 第二步失败时明确告诉用户链接没重置，不把部分成功说成全部成功。
 *
 * 状态策略（判定集中在 `accountActivityViewState`）：
 * - 还没有可展示记录、仍有来源在加载 → 骨架；
 * - 所有来源都已结束、没有任何记录且至少一类失败 → 整卡错误 + 重试；
 * - 有记录，但有来源失败 → 已拿到的记录照常展示，底部一行提示 + 重试；
 * - 没有记录且没有失败 → 单条空态。
 */
export function AccountActivityCard({ username }: AccountActivityCardProps) {
  useI18n();
  const sessions = useSessions();
  const history = useLoginHistory(LOGIN_HISTORY_LIMIT);
  const fetches = useSubscriptionFetches(SUBSCRIPTION_FETCHES_LIMIT);
  const events = useMeEvents(ACCOUNT_ACTIVITY_LIMIT);
  const alert = useSubscriptionAlert();
  const revoke = useRevokeSession();
  const protect = useOneClickProtect();

  const [protectOpen, setProtectOpen] = useState(false);
  const [protectError, setProtectError] = useState<string | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  // 关闭状态按账号隔离：同一标签页里换账号后，新账号的预警仍会出现。
  const [alertDismissed, setAlertDismissed] = useState(() =>
    isSubscriptionAlertDismissed(undefined, username),
  );
  const protectFocus = useFocusReturn<HTMLButtonElement>();
  const resetFocus = useFocusReturn<HTMLButtonElement>();
  // 预警条里的「重置链接」成功后整条预警会消失，焦点要有地方可回。
  const protectButtonRef = useRef<HTMLButtonElement>(null);
  const queries = [sessions, history, fetches, events] as const;

  const sessionRows = sessions.data ?? [];
  const items = mergeAccountActivity({
    sessions: sessionRows,
    history: history.data?.items ?? [],
    fetches: fetches.data?.items ?? [],
    events: events.data ?? [],
  });
  const onlyCurrent =
    !sessions.isPending &&
    !sessions.isError &&
    sessionRows.length > 0 &&
    !hasOtherSessions(sessionRows);
  const failed = queries.filter((query) => query.isError);
  const { loading, showError, partial } = accountActivityViewState(
    queries,
    items.length,
  );
  const retrying = queries.some((query) => query.isFetching);
  const firstError = failed[0]?.error;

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

  function retryFailed() {
    for (const query of queries) {
      if (query.isError) void query.refetch();
    }
  }

  function dismissAlert() {
    setAlertDismissed(true);
    dismissSubscriptionAlertForSession(undefined, username);
  }

  function closeProtect() {
    setProtectOpen(false);
    setProtectError(null);
    protectFocus.restore();
  }

  async function handleProtect() {
    try {
      const result = await protect.mutateAsync();
      const message =
        result.revoked === 0
          ? t("me.accountActivity.protect.successNone")
          : result.revoked === 1
            ? t("me.accountActivity.protect.successOne")
            : t("me.accountActivity.protect.success", { n: result.revoked });
      toast.success(message);
      // 旧链接已经失效：本会话不再重复提示同一条泄露预警。
      setAlertDismissed(true);
      dismissSubscriptionAlertForSession(undefined, username);
      closeProtect();
    } catch (error) {
      const message = protectErrorMessage(error);
      setProtectError(message);
      toast.error(message);
    }
  }

  const showAlert =
    alert.data !== undefined &&
    isSubscriptionAlertSuspected(alert.data.suspected) &&
    !alertDismissed;

  return (
    <Card data-slot="me-account-activity-card" className="gap-0 py-0">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 pb-3 pt-4">
        <CardTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <ActivityIcon
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <span className="truncate">{t("me.accountActivity.title")}</span>
        </CardTitle>
        <Button
          ref={protectButtonRef}
          data-slot="me-one-click-protect"
          variant="outline"
          size="sm"
          className="shrink-0 whitespace-nowrap border-destructive/30 text-destructive hover:bg-destructive/5 hover:text-destructive"
          disabled={protect.isPending}
          onClick={(event) => {
            protectFocus.rememberFromEvent(event);
            setProtectError(null);
            setProtectOpen(true);
          }}
        >
          {protect.isPending ? (
            <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <ShieldCheckIcon className="size-3.5" aria-hidden="true" />
          )}
          {protect.isPending
            ? t("me.accountActivity.protect.pending")
            : t("me.accountActivity.protect.action")}
        </Button>
      </CardHeader>

      {showAlert ? (
        <div className="px-4 pb-3">
          <SubscriptionAlertBar
            alert={alert.data}
            onDismiss={dismissAlert}
            onReset={(trigger) => {
              resetFocus.remember(trigger);
              setResetOpen(true);
            }}
          />
        </div>
      ) : null}

      <CardContent className="px-4 pb-4">
        {loading ? (
          <div className="space-y-2" aria-busy="true">
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className="h-16 w-full rounded-xl" />
            ))}
          </div>
        ) : showError ? (
          <ListError
            title={t("me.accountActivity.loadFailed")}
            message={meErrorText(
              firstError,
              t("me.accountActivity.loadError"),
            )}
            retrying={retrying}
            onRetry={retryFailed}
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon={MonitorSmartphoneIcon}
            title={t("me.accountActivity.empty")}
          />
        ) : (
          <AccountActivityList
            items={items}
            label={t("me.accountActivity.title")}
            onRevoke={handleRevoke}
            revokingId={revoke.isPending ? revoke.variables : null}
          />
        )}

        {partial ? (
          <div
            data-slot="me-account-activity-partial"
            title={meErrorText(
              firstError,
              t("me.accountActivity.loadError"),
            )}
            className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-xs text-muted-foreground"
          >
            <InfoIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0">
              {t("me.accountActivity.partial")}
            </span>
            <Button
              data-slot="me-account-activity-retry"
              variant="link"
              size="sm"
              className="h-auto shrink-0 px-0 text-xs"
              disabled={retrying}
              aria-busy={retrying}
              onClick={retryFailed}
            >
              {retrying ? (
                <Loader2Icon
                  className="size-3 animate-spin"
                  aria-hidden="true"
                />
              ) : null}
              {t("common.retry")}
            </Button>
          </div>
        ) : null}

        {onlyCurrent ? (
          <p
            id="me-only-current"
            data-slot="me-only-current"
            className="mt-2 flex items-center gap-1.5 rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
          >
            <InfoIcon className="size-3.5 shrink-0" aria-hidden="true" />
            {t("sessions.onlyCurrent")}
          </p>
        ) : null}
      </CardContent>

      <AlertDialog
        open={protectOpen}
        onOpenChange={(open) => {
          if (!open && protect.isPending) return;
          if (!open) closeProtect();
          else setProtectOpen(true);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/5 text-destructive">
              <ShieldCheckIcon className="size-5" aria-hidden="true" />
            </AlertDialogMedia>
            <AlertDialogTitle>
              {t("me.accountActivity.protect.title")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("me.accountActivity.protect.desc")}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {protectError ? (
            <p
              data-slot="me-one-click-protect-error"
              role="alert"
              className="rounded-lg bg-destructive/5 px-3 py-2 text-xs leading-relaxed text-destructive"
            >
              {protectError}
            </p>
          ) : null}

          <AlertDialogFooter>
            <AlertDialogCancel disabled={protect.isPending}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              data-slot="me-one-click-protect-confirm"
              variant="destructive-solid"
              disabled={protect.isPending}
              aria-busy={protect.isPending}
              onClick={(event) => {
                event.preventDefault();
                void handleProtect();
              }}
            >
              {protect.isPending ? (
                <Loader2Icon
                  className="size-4 animate-spin"
                  aria-hidden="true"
                />
              ) : null}
              {protect.isPending
                ? t("me.accountActivity.protect.pending")
                : t("me.accountActivity.protect.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ResetSubscriptionDialog
        open={resetOpen}
        onOpenChange={(next) => {
          setResetOpen(next);
          if (!next) resetFocus.restore(protectButtonRef.current);
        }}
        username={username}
        onResetSuccess={() => setAlertDismissed(true)}
      />
    </Card>
  );
}
