import { CheckIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import type { StorePackage } from "@/lib/api";
import {
  formatPriceCents,
  storeForwardChainText,
  storePeriodText,
  storeQuotaText,
  storeSpeedText,
} from "@/lib/store";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

/**
 * 商店套餐卡：名称 + 当前套餐徽章 + 价格 / 周期 + 三行事实 + 卖点 + CTA。
 *
 * 「待处理」不是加载态：同套餐已有未完成订单时，CTA 变成禁用的
 * secondary 文案，避免重复下单（由页面传 `pendingOrder`）。
 */
export function StorePackageCard({
  item,
  current,
  pendingOrder,
  onBuy,
  className,
}: {
  item: StorePackage;
  current: boolean;
  pendingOrder: boolean;
  onBuy: () => void;
  className?: string;
}) {
  const { t } = useI18n();

  return (
    <Card
      data-slot="me-store-card"
      data-package-id={item.id}
      className={cn("min-w-0", className)}
    >
      <CardContent className="flex h-full flex-col gap-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2
            data-slot="me-store-name"
            className="min-w-0 flex-1 truncate text-sm font-medium"
          >
            {item.name}
          </h2>
          {current ? (
            <Badge
              data-slot="me-store-current-badge"
              variant="secondary"
              className="shrink-0 gap-1 font-normal text-primary"
            >
              <CheckIcon className="size-3" aria-hidden="true" />
              {t("me.store.current")}
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-baseline gap-x-1.5">
          <span
            data-slot="me-store-price"
            className="font-mono text-2xl font-semibold tracking-tight tabular-nums"
          >
            {formatPriceCents(item.price_cents)}
          </span>
          <span className="text-xs text-muted-foreground">
            {storePeriodText(item.period_days)}
          </span>
        </div>

        <dl className="space-y-1.5 text-sm">
          <div className="flex min-w-0 items-baseline justify-between gap-3">
            <dt className="shrink-0 text-muted-foreground">
              {t("me.store.facts.traffic")}
            </dt>
            <dd className="min-w-0 truncate text-right tabular-nums">
              {storeQuotaText(item.quota_bytes)}
            </dd>
          </div>
          <div className="flex min-w-0 items-baseline justify-between gap-3">
            <dt className="shrink-0 text-muted-foreground">
              {t("me.store.facts.speed")}
            </dt>
            <dd className="min-w-0 truncate text-right tabular-nums">
              {storeSpeedText(item.speed_limit_kbps)}
            </dd>
          </div>
          <div className="flex min-w-0 items-baseline justify-between gap-3">
            <dt className="shrink-0 text-muted-foreground">
              {t("me.store.facts.forward")}
            </dt>
            <dd
              data-slot="me-store-forward-chain"
              className="min-w-0 truncate text-right tabular-nums"
            >
              {storeForwardChainText(item.forward_limit, item.chain_limit)}
            </dd>
          </div>
        </dl>

        {/* 卖点最多一行：长文本截断并靠 title 看全文，不把卡片撑高。 */}
        {item.store_note ? (
          <p
            data-slot="me-store-note"
            className="truncate text-xs text-muted-foreground"
            title={item.store_note}
          >
            {item.store_note}
          </p>
        ) : null}

        <div className="mt-auto">
          <Button
            data-slot="me-store-buy"
            className="w-full"
            variant={pendingOrder ? "outline" : "default"}
            disabled={pendingOrder}
            title={pendingOrder ? t("me.store.pendingHint") : undefined}
            onClick={onBuy}
          >
            {pendingOrder ? t("me.store.pending") : t("me.store.buy")}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
