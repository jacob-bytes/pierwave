import { useState } from "react";
import {
  CheckIcon,
  CopyIcon,
  KeyRoundIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { Server } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

type CommandKey = "install" | "upgrade" | "uninstall" | "stop" | "restart";

const COMMAND_ORDER: CommandKey[] = [
  "install",
  "upgrade",
  "uninstall",
  "stop",
  "restart",
];

/**
 * 服务器命令面板：主控返回的运维命令只做展示与复制，不在前端执行任何远程操作。
 * `install` 只在创建/重置后返回一次，为空时不占位。
 */
export function ServerCommandsDialog({
  open,
  onOpenChange,
  server,
  onResetToken,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  server: Server;
  /** 「重置令牌获取安装命令」入口；由页面负责切换到重置令牌弹窗。 */
  onResetToken?: () => void;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState<CommandKey | null>(null);
  const commands = server.commands;

  const rows = commands
    ? COMMAND_ORDER.flatMap((key) => {
        const command = commands[key];
        if (!command) return [];
        return [{ key, command, label: t(`servers.commands.${key}`) }];
      })
    : [];
  const needsInstallCommand = !commands?.install;

  async function handleCopy(key: CommandKey, label: string, command: string) {
    if (!(await copyText(command))) {
      toast.error(t("servers.commands.copyFailed"));
      return;
    }
    setCopied(key);
    toast.success(t("servers.commands.copied", { label }));
  }

  // 安装命令只在创建 / 重置连接令牌后由主控返回一次；这里绝不凭空拼一条
  // 假命令，只给出「重置令牌」的明确入口。
  const installResetBlock = (
    <div
      data-slot="commands-install-reset"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border px-3 py-3"
    >
      <p className="min-w-0 text-xs text-muted-foreground">
        {rows.length === 0
          ? t("servers.commands.notReady")
          : t("servers.commands.emptyInstall")}
      </p>
      {onResetToken ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-slot="commands-reset-token"
          onClick={onResetToken}
        >
          <KeyRoundIcon className="icon-sm" aria-hidden="true" />
          {t("servers.commands.resetToken")}
        </Button>
      ) : null}
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <TerminalIcon className="icon-md text-primary" />
            {t("servers.commands.title")}
          </DialogTitle>
          <DialogDescription>
            {t("servers.commands.desc", { name: server.name })}
          </DialogDescription>
        </DialogHeader>

        {commands?.install_warning ? (
          <div
            data-slot="commands-loopback-warning"
            role="status"
            className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs leading-relaxed text-warning"
          >
            <TriangleAlertIcon className="mt-0.5 icon-sm shrink-0" />
            <p className="break-words text-muted-foreground">
              {commands.install_warning}
            </p>
          </div>
        ) : null}

        {rows.length === 0 ? (
          needsInstallCommand ? (
            installResetBlock
          ) : (
            <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground">
              {t("servers.commands.notReady")}
            </p>
          )
        ) : (
          <div className="space-y-3">
            {rows.map((row) => (
              <div key={row.key} className="space-y-1.5">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-medium">{row.label}</span>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() =>
                      void handleCopy(row.key, row.label, row.command)
                    }
                  >
                    {copied === row.key ? (
                      <CheckIcon className="text-primary" />
                    ) : (
                      <CopyIcon />
                    )}
                    {copied === row.key
                      ? t("common.copied")
                      : t("common.copy")}
                  </Button>
                </div>
                <pre
                  className={cn(
                    "max-h-28 overflow-auto rounded-lg border border-border bg-muted/30 p-3",
                    "font-mono text-xs leading-normal break-words whitespace-pre-wrap",
                  )}
                >
                  {row.command}
                </pre>
              </div>
            ))}
            {needsInstallCommand ? installResetBlock : null}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("common.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
