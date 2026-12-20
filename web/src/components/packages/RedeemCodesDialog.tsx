import { useState } from "react";
import { Loader2Icon, TicketIcon } from "lucide-react";
import { toast } from "sonner";
import { CopyButton } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
import type { Package } from "@/lib/api";
import { errorText } from "@/lib/errors";
import {
  isValidRedeemCount,
  REDEEM_CODE_COUNT_MAX,
  REDEEM_CODE_COUNT_MIN,
} from "@/lib/store";
import {
  useCreateRedeemCodes,
  useRedeemCodes,
  useRevokeRedeemCode,
} from "@/lib/queries";
import { dateInputToUnixEndOfDay, formatDate } from "@/lib/time";
import { cn } from "@/lib/utils";
import { t, useI18n } from "@/i18n";

/**
 * 套餐行的「兑换码」对话框：生成 + 查看未使用。
 *
 * 生成后明文码只存在于本次响应与「未使用码」列表里；复制走统一
 * `CopyButton`（含失败回退），不在组件里另写 clipboard 逻辑。
 */
export function RedeemCodesDialog({
  open,
  onOpenChange,
  packageItem,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  packageItem: Package;
}) {
  useI18n();
  const [count, setCount] = useState("10");
  const [expires, setExpires] = useState("");
  const [generated, setGenerated] = useState<{ code: string }[] | null>(null);
  const [showUnused, setShowUnused] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const createCodes = useCreateRedeemCodes();
  const revokeCode = useRevokeRedeemCode();
  const unused = useRedeemCodes(packageItem.id, true, open && showUnused);
  // 兑换码与商店上架是独立端点：商店端点未就绪也不阻塞生成。
  const countValid = isValidRedeemCount(count);
  const pending = createCodes.isPending;

  function confirmRevoke() {
    if (!revokeTarget || revokeCode.isPending) return;
    const code = revokeTarget;
    revokeCode.mutate(
      { code, packageId: packageItem.id },
      {
        onSuccess: () => {
          setRevokeTarget(null);
          setRevokeError(null);
          toast.success(t("packages.redeem.revokeSuccess"));
        },
        onError: (error) => {
          setRevokeError(
            errorText(error, t("packages.redeem.revokeError")),
          );
        },
      },
    );
  }

  function handleGenerate() {
    if (!countValid || pending) return;
    createCodes.mutate(
      {
        package_id: packageItem.id,
        count: Number(count),
        expires_at: expires ? dateInputToUnixEndOfDay(expires) : null,
      },
      {
        onSuccess: (items) => {
          setGenerated(items.map((item) => ({ code: item.code })));
          setShowUnused(false);
          toast.success(t("packages.redeem.generated", { n: items.length }));
        },
        onError: (error) => {
          toast.error(
            errorText(error, t("packages.redeem.generateFailed")),
          );
        },
      },
    );
  }

  const unusedCodes = unused.data ?? [];

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && pending) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="flex max-h-[88vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogHeader className="border-b border-border px-4 py-4 pr-12 sm:px-6">
          <DialogTitle className="flex items-center gap-2">
            <TicketIcon className="size-4 text-muted-foreground" aria-hidden="true" />
            {t("packages.redeem.title", { name: packageItem.name })}
          </DialogTitle>
          <DialogDescription>{t("packages.redeem.desc")}</DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-6">
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-24 space-y-2">
              <Label htmlFor="redeem-count">{t("packages.redeem.count")}</Label>
              <Input
                id="redeem-count"
                inputMode="numeric"
                autoComplete="off"
                value={count}
                disabled={pending}
                aria-invalid={!countValid}
                aria-describedby="redeem-count-hint"
                className="font-mono tabular-nums"
                onChange={(event) => setCount(event.target.value)}
              />
            </div>
            <div className="min-w-40 flex-1 space-y-2">
              <Label htmlFor="redeem-expires">
                {t("packages.redeem.expires")}
              </Label>
              <Input
                id="redeem-expires"
                type="date"
                value={expires}
                disabled={pending}
                onChange={(event) => setExpires(event.target.value)}
              />
            </div>
            <Button
              type="button"
              onClick={handleGenerate}
              disabled={pending || !countValid}
              aria-busy={pending}
            >
              {pending ? <Loader2Icon className="animate-spin" /> : null}
              {pending
                ? t("packages.redeem.generating")
                : t("packages.redeem.generate")}
            </Button>
          </div>
          <p
            id="redeem-count-hint"
            className={cn(
              "text-xs",
              countValid ? "text-muted-foreground" : "text-destructive",
            )}
          >
            {countValid
              ? t("packages.redeem.countHint")
              : t("packages.redeem.countRange", {
                  min: REDEEM_CODE_COUNT_MIN,
                  max: REDEEM_CODE_COUNT_MAX,
                })}
          </p>

          {generated && generated.length > 0 ? (
            <div
              data-slot="redeem-generated"
              className="space-y-2 rounded-lg border border-border p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">
                  {t("packages.redeem.generated", { n: generated.length })}
                </span>
                <CopyButton
                  value={generated.map((item) => item.code).join("\n")}
                  label={t("packages.redeem.action")}
                />
              </div>
              <ul className="max-h-40 space-y-1 overflow-y-auto font-mono text-xs">
                {generated.map((item) => (
                  <li
                    key={item.code}
                    className="flex min-w-0 items-center justify-between gap-2 rounded bg-muted/40 px-2 py-1"
                  >
                    <span className="truncate select-all">{item.code}</span>
                    <CopyButton
                      value={item.code}
                      label={item.code}
                      iconOnly
                    />
                  </li>
                ))}
              </ul>
              <p className="text-xs text-muted-foreground">
                {t("packages.redeem.plaintextHint")}
              </p>
            </div>
          ) : null}

          <div className="border-t border-border pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-2 text-sm font-medium">
                {t("packages.redeem.unusedTitle")}
                {showUnused && unused.data ? (
                  <Badge
                    variant="secondary"
                    className="type-micro font-normal text-muted-foreground tabular-nums"
                  >
                    {t("packages.redeem.unusedCount", {
                      n: unusedCodes.length,
                    })}
                  </Badge>
                ) : null}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setShowUnused((current) => !current)}
                aria-expanded={showUnused}
              >
                {showUnused
                  ? t("packages.redeem.hideUnused")
                  : t("packages.redeem.showUnused")}
              </Button>
            </div>

            {showUnused ? (
              <div className="mt-3">
                {unused.isPending ? (
                  <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
                    <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
                    {t("packages.redeem.unusedTitle")}
                  </div>
                ) : unused.isError ? (
                  <p role="alert" className="py-3 text-xs text-destructive">
                    {errorText(
                      unused.error,
                      t("packages.redeem.unusedLoadFailed"),
                    )}
                  </p>
                ) : unusedCodes.length === 0 ? (
                  <p className="py-3 text-xs text-muted-foreground">
                    {t("packages.redeem.unusedEmpty")}
                  </p>
                ) : (
                  <ul
                    data-slot="redeem-unused-list"
                    className="max-h-48 space-y-1 overflow-y-auto font-mono text-xs"
                  >
                    {unusedCodes.map((item) => (
                      <li
                        key={item.code}
                        className="flex min-w-0 items-center justify-between gap-2 rounded bg-muted/40 px-2 py-1"
                      >
                        <span className="min-w-0 truncate select-all">
                          {item.code}
                        </span>
                        <span className="shrink-0 text-muted-foreground">
                          {item.expires_at
                            ? t("packages.redeem.expiresAt", {
                                date: formatDate(item.expires_at),
                              })
                            : t("packages.redeem.noExpiry")}
                        </span>
                        <CopyButton
                          value={item.code}
                          label={item.code}
                          iconOnly
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="text-destructive"
                          aria-label={t("packages.redeem.revokeAria", {
                            code: item.code,
                          })}
                          onClick={() => {
                            setRevokeError(null);
                            setRevokeTarget(item.code);
                          }}
                        >
                          {t("packages.redeem.revoke")}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}
          </div>

        </div>

        <DialogFooter className="mx-0 mb-0 rounded-none border-border px-4 py-3 sm:px-6">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t("common.close")}
          </Button>
        </DialogFooter>
      </DialogContent>

      <AlertDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open && revokeCode.isPending) return;
          if (!open) {
            setRevokeTarget(null);
            setRevokeError(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("packages.redeem.revokeTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("packages.redeem.revokeDesc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {revokeTarget ? (
            <p className="break-all rounded bg-muted/40 px-2 py-1 font-mono text-xs">
              {revokeTarget}
            </p>
          ) : null}
          {revokeError ? (
            <p role="alert" className="text-xs text-destructive">
              {revokeError}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revokeCode.isPending}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={revokeCode.isPending}
              onClick={(event) => {
                event.preventDefault();
                confirmRevoke();
              }}
            >
              {revokeCode.isPending
                ? t("packages.redeem.revoking")
                : t("packages.redeem.revokeAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  );
}
