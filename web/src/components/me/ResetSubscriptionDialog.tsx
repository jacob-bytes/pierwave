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
import { errorText } from "@/lib/errors";
import { useResetSubscription } from "@/lib/queries";
import { dismissSubscriptionAlertForSession } from "@/lib/subscriptionAlert";
import { t, useI18n } from "@/i18n";

interface ResetSubscriptionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  username: string;
  /** 重置成功后的回调；账户动态用它收起已经处理过的泄露预警。 */
  onResetSuccess?: () => void;
}

/**
 * 重置订阅链接的二次确认（订阅页与账户动态的泄露预警共用）。
 *
 * 旧链接立即失效，所以确认文案必须写清后果；成功后用账号名做 toast，
 * 失败保留对话框并给出可读错误，不假装成功。
 */
export function ResetSubscriptionDialog({
  open,
  onOpenChange,
  username,
  onResetSuccess,
}: ResetSubscriptionDialogProps) {
  useI18n();
  const reset = useResetSubscription();

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && reset.isPending) return;
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-warning/10 text-warning">
            <RotateCcwIcon className="size-5" aria-hidden="true" />
          </AlertDialogMedia>
          <AlertDialogTitle>{t("me.subscription.resetTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("me.subscription.resetDesc")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={reset.isPending}>
            {t("common.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            data-slot="me-subscription-reset-confirm"
            variant="destructive-solid"
            disabled={reset.isPending}
            aria-busy={reset.isPending}
            onClick={(event) => {
              event.preventDefault();
              reset.mutate(undefined, {
                onSuccess: () => {
                  toast.success(t("me.subscription.resetSuccess", { username }));
                  // 旧链接已立即失效：无论从订阅页还是泄露预警进入，本会话都
                  // 不再提示「订阅可能被他人使用」——那说的是刚被替换掉的链接。
                  dismissSubscriptionAlertForSession(undefined, username);
                  onResetSuccess?.();
                  onOpenChange(false);
                },
                onError: (error) => {
                  toast.error(
                    errorText(error, t("me.subscription.resetError")),
                  );
                },
              });
            }}
          >
            {reset.isPending ? (
              <RotateCcwIcon
                className="size-4 animate-spin"
                aria-hidden="true"
              />
            ) : null}
            {t("me.subscription.resetAction")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
