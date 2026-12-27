import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2Icon, ShoppingBagIcon, TriangleAlertIcon } from "lucide-react";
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
import { formatPriceCents, isStorePriceChangedError } from "@/lib/store";
import { queryKeys, useCreateStoreOrder } from "@/lib/queries";
import { useI18n } from "@/i18n";

/**
 * 购买确认：金额、周期、备注，以及「并存 + 用量计入较早套餐」这句事实边界。
 *
 * 提交只创建待处理订单，不假设已经付款；成功后由页面刷新「待处理」状态。
 * 提交时带上当前展示价格 `expected_price_cents`；若后端返回 409
 * `store.price_changed`，保持弹窗打开、刷新商店 / 摘要价格并提示用户
 * 确认新价格后重新提交，绝不静默按新价下单。
 */
export function StorePurchaseDialog({
  packageItem,
  onOpenChange,
}: {
  packageItem: StorePackage;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [note, setNote] = useState("");
  const [priceChanged, setPriceChanged] = useState(false);
  const [refreshingPrice, setRefreshingPrice] = useState(false);
  const createOrder = useCreateStoreOrder();
  const pending = createOrder.isPending;
  const busy = pending || refreshingPrice;

  function submit() {
    if (busy) return;
    setPriceChanged(false);
    createOrder.mutate(
      {
        package_id: packageItem.id,
        expected_price_cents: packageItem.price_cents,
        ...(note.trim() ? { note: note.trim() } : {}),
      },
      {
        onSuccess: () => {
          toast.success(t("me.store.purchase.success"));
          onOpenChange(false);
        },
        onError: (error) => {
          if (isStorePriceChangedError(error)) {
            setPriceChanged(true);
            setRefreshingPrice(true);
            toast.error(t("me.store.purchase.priceChanged"));
            void (async () => {
              try {
                await Promise.all([
                  queryClient.invalidateQueries({ queryKey: queryKeys.meStore }),
                  queryClient.invalidateQueries({
                    queryKey: queryKeys.meSummary,
                  }),
                ]);
              } finally {
                setRefreshingPrice(false);
              }
            })();
            return;
          }
          toast.error(errorText(error, t("me.store.purchase.error")));
        },
      },
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && busy) return;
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
              disabled={busy}
              onChange={(event) => setNote(event.target.value)}
            />
          </div>

          {priceChanged ? (
            <p
              data-slot="me-store-price-changed"
              role="alert"
              className="flex items-start gap-1.5 rounded-md border border-warning/25 bg-warning/10 p-3 text-xs text-warning"
            >
              <TriangleAlertIcon
                className="mt-0.5 size-3.5 shrink-0"
                aria-hidden="true"
              />
              <span className="min-w-0">
                {t("me.store.purchase.priceChanged")}
              </span>
            </p>
          ) : null}

          {/* 事实边界：并存与扣费顺序，删掉用户会以为购买会替换现有套餐。 */}
          <p className="rounded-md bg-muted/50 p-3 text-xs text-muted-foreground">
            {t("me.store.purchase.stacked")}
          </p>
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            {t("common.cancel")}
          </Button>
          <Button type="button" disabled={busy} onClick={submit}>
            {busy ? <Loader2Icon className="animate-spin" /> : null}
            {refreshingPrice
              ? t("me.store.purchase.refreshingPrice")
              : pending
                ? t("me.store.purchase.submitting")
                : t("me.store.purchase.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
