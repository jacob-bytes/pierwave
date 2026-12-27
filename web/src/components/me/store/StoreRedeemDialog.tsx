import { useState } from "react";
import { CheckCircle2Icon, Loader2Icon, TicketIcon } from "lucide-react";
import { toast } from "sonner";
import { ApplyPendingNotice } from "@/components/servers/ApplyPendingWatcher";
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
import type { RedeemResult } from "@/lib/api";
import { isApplyPendingResponse } from "@/lib/applyProgress";
import { errorText } from "@/lib/errors";
import { normalizeRedeemCode } from "@/lib/store";
import { useRedeemStoreCode } from "@/lib/queries";
import { useApplyPendingWatcher } from "@/lib/useApplyPendingWatcher";
import { formatDate } from "@/lib/time";
import { useI18n } from "@/i18n";

/**
 * 「我有兑换码」：输入 → 兑换 → 展示结果（套餐名 / 到期 / 是否并存）。
 *
 * 错误留在弹窗内（兑换码错误、已使用、过期都靠后端判定），不把用户
 * 弹回商店再猜哪里错了；成功也留在弹窗内，先让用户看清到期日与并存说明。
 */
export function StoreRedeemDialog({
  onOpenChange,
}: {
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RedeemResult | null>(null);
  const applyWatch = useApplyPendingWatcher();
  const redeem = useRedeemStoreCode();
  const pending = redeem.isPending;

  function submit() {
    if (pending) return;
    const normalized = normalizeRedeemCode(code);
    if (!normalized) {
      setError(t("me.store.redeem.codeRequired"));
      return;
    }

    setError(null);
    redeem.mutate(normalized, {
      onSuccess: (value) => {
        setResult(value);
        toast.success(t("me.store.redeem.successTitle"));
      },
      onError: (err) => {
        const message = errorText(err, t("me.store.redeem.error"));
        setError(message);
        toast.error(message);
      },
    });
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && pending) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <TicketIcon className="size-4 text-muted-foreground" aria-hidden="true" />
            {t("me.store.redeem.title")}
          </DialogTitle>
          <DialogDescription>{t("me.store.redeem.desc")}</DialogDescription>
        </DialogHeader>

        {result ? (
          <div data-slot="me-store-redeem-success" className="space-y-3">
            <div className="flex items-center gap-2 text-sm font-medium text-primary">
              <CheckCircle2Icon className="size-4" aria-hidden="true" />
              {t("me.store.redeem.successTitle")}
            </div>
            <dl className="space-y-2 text-sm">
              <div className="flex min-w-0 items-baseline justify-between gap-4">
                <dt className="shrink-0 text-muted-foreground">
                  {t("me.store.purchase.package")}
                </dt>
                <dd className="min-w-0 truncate text-right font-medium">
                  {result.package_name}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-4">
                <dt className="shrink-0 text-muted-foreground">
                  {t("me.store.purchase.period")}
                </dt>
                <dd className="text-right">
                  {result.period_days
                    ? t("common.days", { n: result.period_days })
                    : t("me.store.longTerm")}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-4">
                <dt className="shrink-0 text-muted-foreground">
                  {t("me.store.expires")}
                </dt>
                <dd className="text-right">
                  {result.expires_at
                    ? formatDate(result.expires_at)
                    : t("me.store.currentBar.longTerm")}
                </dd>
              </div>
            </dl>
            <p className="rounded-md bg-muted/50 p-3 text-xs text-muted-foreground">
              {result.stacked
                ? t("me.store.redeem.successStacked")
                : t("me.store.redeem.successNotStacked")}
            </p>
            {isApplyPendingResponse(result) ? (
              <p
                data-slot="me-store-redeem-apply-pending"
                className="rounded-md bg-muted/50 p-3 text-xs text-muted-foreground"
              >
                {t("me.store.redeem.applyPending")}
              </p>
            ) : null}
            {/* 会员端只展示中性「已保存 / 等待生效」提示；失败细节只给管理员。 */}
            <ApplyPendingNotice watcher={applyWatch} />
          </div>
        ) : (
          <div className="space-y-2">
            <Label htmlFor="me-store-redeem-code">
              {t("me.store.redeem.code")}
            </Label>
            <Input
              id="me-store-redeem-code"
              autoComplete="off"
              autoFocus
              placeholder={t("me.store.redeem.codePlaceholder")}
              value={code}
              disabled={pending}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? "me-store-redeem-error" : undefined}
              className="font-mono"
              onChange={(event) => {
                setCode(event.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") submit();
              }}
            />
            {error ? (
              <p
                id="me-store-redeem-error"
                role="alert"
                className="text-xs text-destructive"
              >
                {error}
              </p>
            ) : null}
          </div>
        )}

        <DialogFooter>
          {result ? (
            <Button type="button" onClick={() => onOpenChange(false)}>
              {t("common.close")}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => onOpenChange(false)}
              >
                {t("common.cancel")}
              </Button>
              <Button type="button" disabled={pending} onClick={submit}>
                {pending ? <Loader2Icon className="animate-spin" /> : null}
                {pending
                  ? t("me.store.redeem.submitting")
                  : t("me.store.redeem.submit")}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
