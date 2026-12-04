import { Badge } from "@/components/ui/badge";
import { statusToneClasses } from "@/components/packages/packageTone";
import { orderStatusLabel, orderStatusTone } from "@/lib/store";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

/**
 * 订单状态徽章：管理端订单页与用户商店共用。
 *
 * 色板复用套餐状态的四态（primary / warning / muted），不为订单再引入新色相。
 */
export function OrderStatusBadge({
  status,
  className,
}: {
  status: string;
  className?: string;
}) {
  useI18n();
  const tone = orderStatusTone(status);

  return (
    <Badge
      variant="outline"
      className={cn(
        "shrink-0 border-transparent font-normal",
        statusToneClasses[tone],
        className,
      )}
    >
      {orderStatusLabel(status)}
    </Badge>
  );
}
