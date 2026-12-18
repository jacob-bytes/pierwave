import { useState } from "react";
import { Loader2Icon, TriangleAlertIcon } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/FormField";
import { UnsavedChangesAlert } from "@/components/common/UnsavedChangesAlert";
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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { MeChain } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { isApplySavedFailureError } from "@/lib/useApplyPendingWatcher";
import {
  CHAIN_NAME_MAX_CHARS,
  chainDisableConfirm,
  chainEditSuccess,
  chainEnableHint,
  editableChainFields,
  planChainEdit,
} from "@/lib/myChains";
import { useUpdateMyChain } from "@/lib/queries";
import { useUnsavedChangesGuard } from "@/lib/useUnsavedChangesGuard";
import { t, useI18n } from "@/i18n";

/**
 * 编辑自己的链：只暴露名称、目标与启用开关。
 *
 * 模板 / groups / 入口端口由系统固定，换模板请删除后重建；停用会从服务器
 * 移除转发链并释放端口，所以点了保存后还要再过一次确认框。
 */
export function MyChainEditDialog({
  chain,
  open,
  onOpenChange,
}: {
  chain: MeChain;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  useI18n();
  const update = useUpdateMyChain();
  const [fields, setFields] = useState(() => editableChainFields(chain));
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<"name" | "targetHost" | "targetPort", string>>
  >({});
  const [error, setError] = useState<string | null>(null);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [initialSnapshot] = useState(() => JSON.stringify(fields));
  const dirty = JSON.stringify(fields) !== initialSnapshot;

  function submit(force = false) {
    // 与 `chainEditError` 同一套规则，但按字段拆开：FormField 才能把错误
    // 通过 aria-describedby / aria-invalid 关联到对应输入框。
    const nextErrors: Partial<
      Record<"name" | "targetHost" | "targetPort", string>
    > = {};
    if (!fields.name.trim()) {
      nextErrors.name = t("me.chains.form.nameRequired");
    }
    const host = fields.targetHost.trim();
    if (fields.enabled && !host) {
      nextErrors.targetHost = t("me.chains.form.targetRequired");
    }
    if (host || fields.enabled) {
      const port = Number(fields.targetPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        nextErrors.targetPort = t("me.chains.form.portRange");
      }
    }
    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      setError(null);
      const id = nextErrors.name
        ? "my-chain-edit-name"
        : nextErrors.targetHost
          ? "my-chain-edit-target-host"
          : "my-chain-edit-target-port";
      window.requestAnimationFrame(() => {
        document.getElementById(id)?.focus();
      });
      return;
    }
    const plan = planChainEdit(chain, fields);
    if (!plan.hasChanges) {
      onOpenChange(false);
      return;
    }
    if (plan.needsDisableConfirm && !force) {
      setConfirmDisable(true);
      return;
    }
    setError(null);
    update.mutate(
      { id: chain.id, input: plan.input },
      {
        onSuccess: (updated) => {
          toast.success(chainEditSuccess(plan, updated));
          onOpenChange(false);
        },
        onError: (submitError) => {
          if (isApplySavedFailureError(submitError)) {
            onOpenChange(false);
            return;
          }
          const message = errorText(submitError, t("me.chains.editError"));
          setError(message);
          toast.error(message);
        },
      },
    );
  }

  const unsavedGuard = useUnsavedChangesGuard({
    open,
    dirty,
    pending: update.isPending || confirmDisable,
    onOpenChange,
  });

  const confirm = chainDisableConfirm();

  return (
    <Dialog open={open} onOpenChange={unsavedGuard.handleOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("me.chains.editTitle")}</DialogTitle>
          <DialogDescription>{t("me.chains.editDesc")}</DialogDescription>
        </DialogHeader>

        <form
          id="my-chain-edit-form"
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <FormField
            label={t("me.chains.form.name")}
            htmlFor="my-chain-edit-name"
            required
            error={fieldErrors.name}
          >
            <Input
              id="my-chain-edit-name"
              value={fields.name}
              autoComplete="off"
              maxLength={CHAIN_NAME_MAX_CHARS}
              disabled={update.isPending}
              onChange={(event) => {
                setFields((current) => ({
                  ...current,
                  name: event.target.value,
                }));
                setFieldErrors((current) => ({ ...current, name: undefined }));
              }}
            />
          </FormField>

          <div className="grid gap-4 sm:grid-cols-[1fr_7rem]">
            <FormField
              label={t("me.chains.form.targetHost")}
              htmlFor="my-chain-edit-target-host"
              error={fieldErrors.targetHost}
            >
              <Input
                id="my-chain-edit-target-host"
                value={fields.targetHost}
                autoComplete="off"
                disabled={update.isPending}
                placeholder={t("me.chains.form.targetHostPlaceholder")}
                onChange={(event) => {
                  setFields((current) => ({
                    ...current,
                    targetHost: event.target.value,
                  }));
                  setFieldErrors((current) => ({
                    ...current,
                    targetHost: undefined,
                  }));
                }}
              />
            </FormField>
            <FormField
              label={t("me.chains.form.targetPort")}
              htmlFor="my-chain-edit-target-port"
              error={fieldErrors.targetPort}
            >
              <Input
                id="my-chain-edit-target-port"
                value={fields.targetPort}
                inputMode="numeric"
                autoComplete="off"
                disabled={update.isPending}
                placeholder="443"
                onChange={(event) => {
                  setFields((current) => ({
                    ...current,
                    targetPort: event.target.value,
                  }));
                  setFieldErrors((current) => ({
                    ...current,
                    targetPort: undefined,
                  }));
                }}
              />
            </FormField>
          </div>

          <div className="flex items-start justify-between gap-3 rounded-md border border-border px-3 py-2.5">
            <div className="min-w-0 space-y-1">
              <Label htmlFor="my-chain-edit-enabled" className="text-sm">
                {t("common.enabled")}
              </Label>
              {!chain.enabled ? (
                <p className="text-xs text-muted-foreground">
                  {chainEnableHint()}
                </p>
              ) : null}
            </div>
            <Switch
              id="my-chain-edit-enabled"
              className="after:-inset-y-4"
              checked={fields.enabled}
              disabled={update.isPending}
              aria-label={t("common.enabled")}
              onCheckedChange={(checked) =>
                setFields((current) => ({ ...current, enabled: checked }))
              }
            />
          </div>

          {error ? (
            <p
              role="alert"
              className="rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </p>
          ) : null}
        </form>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => unsavedGuard.handleOpenChange(false)}
            disabled={update.isPending}
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            form="my-chain-edit-form"
            disabled={update.isPending}
          >
            {update.isPending ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
            {update.isPending ? t("common.saving") : t("me.chains.editSubmit")}
          </Button>
        </DialogFooter>
      </DialogContent>

      <AlertDialog
        open={confirmDisable}
        onOpenChange={(next) => {
          if (update.isPending) return;
          setConfirmDisable(next);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-warning/10 text-warning">
              <TriangleAlertIcon className="size-5" aria-hidden="true" />
            </AlertDialogMedia>
            <AlertDialogTitle>{confirm.title}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirm.description}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={update.isPending}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive-solid"
              disabled={update.isPending}
              onClick={(event) => {
                event.preventDefault();
                setConfirmDisable(false);
                submit(true);
              }}
            >
              {t("me.chains.disableConfirmAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <UnsavedChangesAlert
        open={unsavedGuard.confirmOpen}
        onOpenChange={unsavedGuard.setConfirmOpen}
        onDiscard={unsavedGuard.discard}
      />
    </Dialog>
  );
}
