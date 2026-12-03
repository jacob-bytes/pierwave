import { TriangleAlertIcon, XIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { SubscriptionAlert } from "@/lib/api";
import {
  subscriptionAlertCounts,
  subscriptionAlertReasonLabels,
  subscriptionAlertWindowText,
} from "@/lib/subscriptionAlert";
import { t, useI18n } from "@/i18n";

interface SubscriptionAlertBarProps {
  alert: SubscriptionAlert;
  /** 关闭预警（本次会话内不再出现）。 */
  onDismiss: () => void;
  /** 快捷重置订阅链接；由调用方打开确认对话框。 */
  onReset: (trigger: HTMLButtonElement) => void;
}

/**
 * 账户动态卡顶部的泄露预警条。
 *
 * 只在后端 `suspected === true` 时由父组件渲染；它不拦截任何操作、不弹窗，
 * 也不自动聚焦。原因（多 IP / 爬虫 UA）与窗口内计数直接给出，「重置链接」
 * 复用订阅页的确认对话框，避免在提示条里直接执行不可逆动作。
 */
export function SubscriptionAlertBar({
  alert,
  onDismiss,
  onReset,
}: SubscriptionAlertBarProps) {
  useI18n();
  const reasons = subscriptionAlertReasonLabels(alert.reasons, t);
  const counts = subscriptionAlertCounts(alert);
  const window = subscriptionAlertWindowText(alert.window_seconds, t);

  return (
    <div
      data-slot="me-subscription-alert"
      role="status"
      className="flex flex-wrap items-start gap-x-2 gap-y-2 rounded-xl border border-warning/30 bg-warning/5 px-3 py-2.5"
    >
      <TriangleAlertIcon
        className="mt-0.5 size-4 shrink-0 text-warning"
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 basis-56 space-y-1">
        <p
          data-slot="me-subscription-alert-title"
          className="text-sm font-medium text-warning"
        >
          {t("me.securityAlert.title")}
        </p>
        {reasons.length > 0 ? (
          <div
            data-slot="me-subscription-alert-reasons"
            className="flex flex-wrap items-center gap-1.5"
          >
            {reasons.map((reason) => (
              <Badge
                key={reason}
                variant="outline"
                className="h-5 max-w-full border-warning/30 bg-warning/10 font-normal text-warning"
              >
                <span className="truncate">{reason}</span>
              </Badge>
            ))}
          </div>
        ) : null}
        <p
          data-slot="me-subscription-alert-detail"
          className="text-xs text-muted-foreground"
        >
          {t("me.securityAlert.detailFetches", { fetches: counts.fetches })}
        </p>
        {counts.ips > 0 ? (
          <p
            data-slot="me-subscription-alert-ips"
            className="text-xs text-muted-foreground"
          >
            {t("me.securityAlert.detailIps", { ips: counts.ips, window })}
          </p>
        ) : null}
      </div>
      <div className="ms-auto flex shrink-0 items-center gap-1">
        <Button
          data-slot="me-subscription-alert-reset"
          variant="outline"
          size="sm"
          className="whitespace-nowrap border-warning/30 text-warning hover:bg-warning/10 hover:text-warning"
          onClick={(event) => onReset(event.currentTarget)}
        >
          {t("me.subscription.reset")}
        </Button>
        <Button
          data-slot="me-subscription-alert-dismiss"
          variant="ghost"
          size="icon-sm"
          className="max-sm:min-h-10"
          aria-label={t("me.securityAlert.dismiss")}
          title={t("me.securityAlert.dismiss")}
          onClick={onDismiss}
        >
          <XIcon className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
