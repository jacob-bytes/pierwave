import { useState } from "react";
import {
  CheckIcon,
  CopyIcon,
  KeyRoundIcon,
  Loader2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { toast } from "sonner";
import { UnsavedChangesAlert } from "@/components/common/UnsavedChangesAlert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import type { ResetServerTokenResponse, Server } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { errorText, isNotFound } from "@/lib/errors";
import { isRunnableInstallCommand } from "@/lib/publicBase";
import { useResetServerToken } from "@/lib/queries";
import { useUnsavedChangesGuard } from "@/lib/useUnsavedChangesGuard";
import { useI18n } from "@/i18n";

/**
 * 重置连接令牌：先二次确认破坏性后果，成功后只展示新的安装命令。
 * 旧 token 由主控立即作废，前端不做任何远程执行。
 */
export function ServerTokenResetDialog({
  open,
  onOpenChange,
  server,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  server: Server;
}) {
  const { t } = useI18n();
  const resetToken = useResetServerToken();
  const [result, setResult] = useState<ResetServerTokenResponse | null>(null);
  const [copied, setCopied] = useState<"token" | "command" | null>(null);
  // 新的 token 与安装命令只显示这一次；旧 token 已立即失效，关闭后就只能
  // 再次重置。复制过 token 或安装命令（任一个）后才允许直接关闭。
  const [tokenCopied, setTokenCopied] = useState(false);
  const [commandCopied, setCommandCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const installRunnable = result
    ? isRunnableInstallCommand(result.install_command)
    : false;
  const unsavedGuard = useUnsavedChangesGuard({
    open,
    dirty: result !== null && !tokenCopied && !commandCopied,
    pending: resetToken.isPending,
    onOpenChange,
  });

  async function handleReset() {
    if (resetToken.isPending) return;
    setError(null);
    try {
      const next = await resetToken.mutateAsync({ id: server.id });
      setResult(next);
    } catch (submitError) {
      setError(
        isNotFound(submitError)
          ? t("servers.tokenReset.notReady404")
          : errorText(submitError, t("servers.tokenReset.error")),
      );
    }
  }

  async function handleCopy(kind: "token" | "command") {
    if (!result) return;
    const value = kind === "token" ? result.token : result.install_command;
    if (!(await copyText(value))) {
      toast.error(t("servers.tokenReset.copyFailed"));
      return;
    }
    setCopied(kind);
    if (kind === "token") setTokenCopied(true);
    else setCommandCopied(true);
    toast.success(
      kind === "token"
        ? t("servers.tokenDialog.copiedLabel", { label: t("servers.tokenReset.tokenLabel") })
        : t("servers.tokenReset.copied"),
    );
  }

  return (
    <Dialog open={open} onOpenChange={unsavedGuard.handleOpenChange}>
      <DialogContent className="space-y-4 sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRoundIcon className="icon-md text-primary" />
            {result
              ? t("servers.tokenReset.successTitle")
              : t("servers.tokenReset.title")}
          </DialogTitle>
          <DialogDescription>
            {result
              ? t("servers.tokenReset.successDesc")
              : t("servers.tokenReset.desc", { name: server.name })}
          </DialogDescription>
        </DialogHeader>

        {result ? (
          <div className="space-y-2" data-slot="token-reset-token">
            <div className="flex items-center justify-between gap-3">
              <Label>{t("servers.tokenReset.tokenLabel")}</Label>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => void handleCopy("token")}
              >
                {copied === "token" ? (
                  <CheckIcon className="text-primary" />
                ) : (
                  <CopyIcon />
                )}
                {copied === "token" ? t("common.copied") : t("common.copy")}
              </Button>
            </div>
            <code className="block rounded-lg border border-border bg-muted/30 p-3 font-mono text-xs break-all">
              {result.token}
            </code>
          </div>
        ) : null}

        {result && installRunnable ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3">
              <Label>{t("servers.tokenReset.installCommand")}</Label>
              <Button variant="ghost" size="xs" onClick={() => void handleCopy("command")}>
                {copied === "command" ? (
                  <CheckIcon className="text-primary" />
                ) : (
                  <CopyIcon />
                )}
                {copied === "command" ? t("common.copied") : t("common.copy")}
              </Button>
            </div>
            <pre className="max-h-40 overflow-auto rounded-lg border border-border bg-muted/30 p-3 font-mono text-xs leading-normal break-words whitespace-pre-wrap">
              {result.install_command}
            </pre>
          </div>
        ) : result ? (
          <div
            data-slot="token-reset-install-unavailable"
            role="status"
            className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs leading-relaxed text-warning"
          >
            <TriangleAlertIcon className="mt-0.5 icon-sm shrink-0" />
            <div className="min-w-0 space-y-1">
              <p className="font-medium">
                {t("servers.tokenReset.installUnavailable")}
              </p>
              <p className="break-words text-muted-foreground">
                {result.install_command}
              </p>
            </div>
          </div>
        ) : (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs">
            <TriangleAlertIcon className="mt-0.5 icon-sm shrink-0 text-destructive" />
            <p className="text-muted-foreground">
              {t("servers.tokenReset.warning")}
            </p>
          </div>
        )}

        {result?.install_warning ? (
          <div
            data-slot="token-reset-loopback-warning"
            role="status"
            className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs leading-relaxed text-warning"
          >
            <TriangleAlertIcon className="mt-0.5 icon-sm shrink-0" />
            <p className="break-words text-muted-foreground">
              {result.install_warning}
            </p>
          </div>
        ) : null}

        {error ? (
          <p role="alert" aria-live="polite" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}

        <DialogFooter>
          {result ? (
            <Button onClick={() => unsavedGuard.handleOpenChange(false)}>
              {t("servers.tokenReset.done")}
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                onClick={() => unsavedGuard.handleOpenChange(false)}
                disabled={resetToken.isPending}
              >
                {t("common.cancel")}
              </Button>
              <Button
                variant="destructive"
                onClick={() => void handleReset()}
                disabled={resetToken.isPending}
              >
                {resetToken.isPending ? (
                  <Loader2Icon className="animate-spin" />
                ) : (
                  <KeyRoundIcon className="icon-md" />
                )}
                {resetToken.isPending
                  ? t("servers.tokenReset.confirming")
                  : t("servers.tokenReset.confirm")}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
      <UnsavedChangesAlert
        open={unsavedGuard.confirmOpen}
        onOpenChange={unsavedGuard.setConfirmOpen}
        onDiscard={unsavedGuard.discard}
        title={t("servers.tokenDialog.closeTitle")}
        description={t("servers.tokenDialog.closeDesc")}
        confirmLabel={t("servers.tokenDialog.closeConfirm")}
        cancelLabel={t("servers.tokenDialog.closeKeep")}
      />
    </Dialog>
  );
}
