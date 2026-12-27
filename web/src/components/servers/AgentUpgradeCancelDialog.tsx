import { useState } from "react";
import { Loader2Icon, TriangleAlertIcon, Undo2Icon } from "lucide-react";
import { toast } from "sonner";
import {
  Alert,
  AlertDescription,
} from "@/components/ui/alert";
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
import { displayAgentVersion } from "@/lib/agentUpgrade";
import type { Server } from "@/lib/api";
import { errorText, isNotFound } from "@/lib/errors";
import { useCancelAgentUpgrade } from "@/lib/queries";
import { t, useI18n } from "@/i18n";

/**
 * 取消某台服务器待处理的 Agent 升级（后端 4B：`POST /servers/{id}/upgrade/cancel`）。
 *
 * 取消只停止待处理升级并清空目标版本，**不卸载 / 不回滚当前版本**；确认框
 * 明确写出这一点。无 pending 时后端幂等返回 `{ cancelled: false }`，按成功
 * 关闭并提示没有待处理升级。关闭 / 取消不会调用接口。
 */
export function AgentUpgradeCancelDialog({
  open,
  onOpenChange,
  server,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  server: Server;
}) {
  useI18n();
  const cancelUpgrade = useCancelAgentUpgrade(server.id);
  const [error, setError] = useState<string | null>(null);

  const currentLabel =
    displayAgentVersion(server.agent_version) ||
    t("servers.upgradeDialog.notReported");
  const targetLabel =
    displayAgentVersion(server.agent_target_version) ||
    t("servers.upgradeDialog.latest");

  function handleOpenChange(next: boolean) {
    if (!next && cancelUpgrade.isPending) return;
    if (!next) setError(null);
    onOpenChange(next);
  }

  function handleConfirm() {
    if (cancelUpgrade.isPending) return;
    setError(null);
    cancelUpgrade.mutate(undefined, {
      onSuccess: (result) => {
        toast.success(
          result.cancelled
            ? t("servers.agentUpgrade.cancelSuccess")
            : t("servers.agentUpgrade.cancelNothing"),
        );
        onOpenChange(false);
      },
      onError: (cause) => {
        const message = isNotFound(cause)
          ? t("servers.agentUpgrade.cancelNotReady404")
          : errorText(cause, t("servers.agentUpgrade.cancelError"));
        setError(message);
        toast.error(message);
      },
    });
  }

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-warning/10 text-warning">
            <Undo2Icon className="size-5" />
          </AlertDialogMedia>
          <AlertDialogTitle>
            {t("servers.agentUpgrade.cancelTitle")}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("servers.agentUpgrade.cancelDesc", { name: server.name })}
          </AlertDialogDescription>
        </AlertDialogHeader>

        <dl className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/30 p-3 text-xs">
          <div className="flex flex-col gap-1">
            <dt className="text-muted-foreground">
              {t("servers.upgradeDialog.current")}
            </dt>
            <dd className="font-mono text-sm text-foreground">{currentLabel}</dd>
          </div>
          <div className="flex flex-col gap-1">
            <dt className="text-muted-foreground">
              {t("servers.upgradeDialog.target")}
            </dt>
            <dd className="font-mono text-sm text-foreground">{targetLabel}</dd>
          </div>
        </dl>

        {error ? (
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={cancelUpgrade.isPending}>
            {t("servers.agentUpgrade.cancelKeep")}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={cancelUpgrade.isPending}
            onClick={(event) => {
              event.preventDefault();
              handleConfirm();
            }}
          >
            {cancelUpgrade.isPending ? (
              <Loader2Icon className="animate-spin" />
            ) : null}
            {cancelUpgrade.isPending
              ? t("servers.agentUpgrade.cancelActionPending")
              : t("servers.agentUpgrade.cancelAction")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
