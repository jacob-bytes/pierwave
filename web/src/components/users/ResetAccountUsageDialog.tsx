import { RotateCcwIcon } from "lucide-react";
import { toast } from "sonner";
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
import type { UserView } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatBytes } from "@/lib/format";
import { useResetAccountUsage } from "@/lib/queries";
import { isApplySavedFailureError } from "@/lib/useApplyPendingWatcher";
import { useI18n } from "@/i18n";

export function ResetAccountUsageDialog({

  user,
  open,
  onOpenChange,
}: {
  user: UserView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const resetUsage = useResetAccountUsage();

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && resetUsage.isPending) return;
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-warning/10 text-warning">
            <RotateCcwIcon className="icon-lg" />
          </AlertDialogMedia>
          <AlertDialogTitle>{t("users.resetUsage.title")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("users.resetUsage.desc", {
              username: user.username,
              used: formatBytes(user.used_bytes),
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={resetUsage.isPending}>
            {t("common.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={resetUsage.isPending}
            onClick={(event) => {
              event.preventDefault();
              resetUsage.mutate(user.id, {
                onSuccess: (updated) => {
                  // 无变化（本来就没有需要丢弃的历史累计）不弹「已重置」，
                  // 避免每次点一下都无条件提示成功。
                  if (updated.used_bytes !== user.used_bytes) {
                    toast.success(t("users.resetUsage.success"));
                  }
                  onOpenChange(false);
                },
                onError: (error) => {
                  if (isApplySavedFailureError(error)) {
                    onOpenChange(false);
                    return;
                  }
                  toast.error(
                    errorText(error, t("users.resetUsage.error")),
                  );
                },
              });
            }}
          >
            {t("users.resetUsage.action")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
