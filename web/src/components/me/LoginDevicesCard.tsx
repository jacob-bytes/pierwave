import { useState } from "react";
import { InfoIcon, Loader2Icon, LogOutIcon } from "lucide-react";
import { toast } from "sonner";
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
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { LoginSession } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { useFocusReturn } from "@/lib/focusReturn";
import {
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
 * 用户端「登录设备」：列表 + 单个踢出 + 退出其他设备。
 * 所有数据来自 `/api/v1/sessions`，服务端按会话用户过滤。
 *
 * 「退出其他设备」属于卡片级动作，放在 CardHeader 里与标题同一行；
 * 不再落到列表上方，避免 1440 下出现「左上标题 + 右下按钮」的错位。
 * 设备多时只有列表限高滚动（`scrollable`），卡头始终在滚动区外可见。
 *
 * 当前设备行只展示、不提供退出入口；只有当前会话时按钮置灰，
 * 并在列表下方说明原因（「只有当前设备在登录」）。
 */
export function LoginDevicesCard() {
  useI18n();
  const sessions = useSessions();
  const revoke = useRevokeSession();
  const revokeOthers = useRevokeOtherSessions();
  const [confirmOthers, setConfirmOthers] = useState(false);
  const focusReturn = useFocusReturn<HTMLButtonElement>();
  const rows = sessions.data ?? [];
  const othersCount = otherSessionCount(rows);
  const hasOthers = hasOtherSessions(rows);
  const onlyCurrent =
    !sessions.isPending && !sessions.isError && rows.length > 0 && !hasOthers;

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
    <Card data-slot="me-login-devices-card" className="gap-4">
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <CardTitle className="flex min-w-0 items-center self-stretch truncate text-sm font-medium">
          {t("sessions.title")}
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
      <CardContent className="space-y-3">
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
          emptySize="default"
          scrollable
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
                <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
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
