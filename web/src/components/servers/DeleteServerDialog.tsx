import { useState } from "react";
import { toast } from "sonner";
import { Trash2Icon } from "lucide-react";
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
import { Alert, AlertDescription } from "@/components/ui/alert";
import type { Server } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { useDeleteServer } from "@/lib/queries";
import { t } from "@/i18n";

interface DeleteServerDialogProps {
  server: Server;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 删除成功后由列表清理该行的选择与其它本地状态。 */
  onDeleted?: (id: string) => void;
}

/**
 * 删除服务器：破坏性操作，显示服务器名与后果。
 *
 * 409（被链 / 模板 / 停用快照引用）等失败态留在对话框内展示后端原因，
 * 不关闭、不报成功；用户需要先处理引用。
 */
export function DeleteServerDialog({
  server,
  open,
  onOpenChange,
  onDeleted,
}: DeleteServerDialogProps) {
  const deleteServer = useDeleteServer();
  const [error, setError] = useState<string | null>(null);

  const handleOpenChange = (next: boolean) => {
    if (!next && deleteServer.isPending) return;
    if (!next) setError(null);
    onOpenChange(next);
  };

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive">
            <Trash2Icon className="size-5" />
          </AlertDialogMedia>
          <AlertDialogTitle>{t("servers.deleteDialog.title")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("servers.deleteDialog.desc", { name: server.name })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleteServer.isPending}>
            {t("common.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={deleteServer.isPending}
            onClick={(event) => {
              event.preventDefault();
              setError(null);
              deleteServer.mutate(
                { id: server.id },
                {
                  onSuccess: () => {
                    onDeleted?.(server.id);
                    toast.success(t("servers.deleteDialog.success"));
                    onOpenChange(false);
                  },
                  onError: (submitError) => {
                    const message = errorText(
                      submitError,
                      t("servers.deleteDialog.error"),
                    );
                    setError(message);
                    toast.error(message);
                  },
                },
              );
            }}
          >
            {deleteServer.isPending
              ? t("servers.deleteDialog.deleting")
              : t("servers.deleteDialog.action")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
