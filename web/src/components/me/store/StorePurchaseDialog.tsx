import { useState } from "react";
import { Loader2Icon, ShoppingBagIcon } from "lucide-react";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { StorePackage } from "@/lib/api";
import { errorText } from "@/lib/errors";
import { formatPriceCents } from "@/lib/store";
import { useCreateStoreOrder } from "@/lib/queries";
import { useI18n } from "@/i18n";

/**
 * 购买确认：金额、周期、备注，以及「并存 + 用量计入较早套餐」这句事实边界。
 *
 * 提交只创建待处理订单，不假设已经付款；成功后由页面刷新「待处理」状态。
 */
export function StorePurchaseDialog({
  packageItem,
  onOpenChange,
}: {
  packageItem: StorePackage;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const [note, setNote] = useState("");
  const createOrder = useCreateStoreOrder();
  const pending = createOrder.isPending;

  function submit() {
    if (pending) return;
    createOrder.mutate(
      {
        package_id: packageItem.id,
        ...(note.trim() ? { note: note.trim() } : {}),
      },
      {
        onSuccess: () => {
          toast.success(t("me.store.purchase.success"));
          onOpenChange(false);
        },
        onError: (error) => {
          toast.error(errorText(error, t("me.store.purchase.error")));
        },
      },
    );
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
            <ShoppingBagIcon className="size-4 text-muted-foreground" aria-hidden="true" />
            {t("me.store.purchase.title")}
          </DialogTitle>
          <DialogDescription>
            {t("me.store.purchase.desc")}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <dl className="space-y-2 text-sm">
            <div className="flex min-w-0 items-baseline justify-between gap-4">
              <dt className="shrink-0 text-muted-foreground">
                {t("me.store.purchase.package")}
              </dt>
              <dd className="min-w-0 truncate text-right font-medium">
                {packageItem.name}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="shrink-0 text-muted-foreground">
                {t("me.store.purchase.amount")}
              </dt>
              <dd className="font-mono text-right font-medium tabular-nums">
                {formatPriceCents(packageItem.price_cents)}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="shrink-0 text-muted-foreground">
                {t("me.store.purchase.period")}
              </dt>
              <dd className="text-right">
                {packageItem.period_days
                  ? t("common.days", { n: packageItem.period_days })
                  : t("me.store.longTerm")}
              </dd>
            </div>
          </dl>

          <div className="space-y-2">
            <Label htmlFor="store-order-note">
              {t("me.store.purchase.note")}
            </Label>
            <Input
              id="store-order-note"
              autoComplete="off"
              placeholder={t("me.store.purchase.notePlaceholder")}
              value={note}
              maxLength={500}
              disabled={pending}
              onChange={(event) => setNote(event.target.value)}
            />
          </div>

          {/* 事实边界：并存与扣费顺序，删掉用户会以为购买会替换现有套餐。 */}
          <p className="rounded-md bg-muted/50 p-3 text-xs text-muted-foreground">
            {t("me.store.purchase.stacked")}
          </p>
        </div>

        <DialogFooter>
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
              ? t("me.store.purchase.submitting")
              : t("me.store.purchase.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
