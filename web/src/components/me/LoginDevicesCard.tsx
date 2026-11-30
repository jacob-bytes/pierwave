import { useState } from "react";
import { LogOutIcon } from "lucide-react";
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
import {
  useRevokeOtherSessions,
  useRevokeSession,
  useSessions,
} from "@/lib/queries";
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
 */
export function LoginDevicesCard() {
  useI18n();
  const sessions = useSessions();
  const revoke = useRevokeSession();
  const revokeOthers = useRevokeOtherSessions();
  const [confirmOthers, setConfirmOthers] = useState(false);
  const rows = sessions.data ?? [];
  const hasOthers = rows.some((session) => !session.current);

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
    try {
      const result = await revokeOthers.mutateAsync();
      toast.success(t("sessions.kickedOthers", { n: result.revoked }));
    } catch (error) {
      toast.error(errorText(error, t("sessions.kickFailed")));
    } finally {
      setConfirmOthers(false);
    }
  }

  return (
    <Card data-slot="me-login-devices-card" className="gap-4">
      <CardHeader className="flex flex-row items-center justify-between gap-3">
        <CardTitle className="flex min-w-0 items-center self-stretch truncate text-sm font-medium">
          {t("sessions.title")}
        </CardTitle>
        {hasOthers ? (
          <Button
            data-slot="me-revoke-others"
            variant="outline"
            size="sm"
            className="shrink-0 whitespace-nowrap"
            disabled={revokeOthers.isPending}
            onClick={() => setConfirmOthers(true)}
          >
            <LogOutIcon className="size-3.5" aria-hidden="true" />
            {t("sessions.kickOthers")}
          </Button>
        ) : null}
      </CardHeader>
      <CardContent>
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
        />
      </CardContent>

      <AlertDialog
        open={confirmOthers}
        onOpenChange={(open) => {
          if (!open && revokeOthers.isPending) return;
          setConfirmOthers(open);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <LogOutIcon className="size-5" aria-hidden="true" />
            </AlertDialogMedia>
            <AlertDialogTitle>{t("sessions.kickOthersTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("sessions.kickOthersDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revokeOthers.isPending}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={revokeOthers.isPending}
              onClick={(event) => {
                event.preventDefault();
                void handleRevokeOthers();
              }}
            >
              {t("sessions.kickOthersConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
