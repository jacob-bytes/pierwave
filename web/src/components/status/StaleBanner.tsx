import { RefreshCwIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/**
 * 公开页轮询瞬时失败的非阻塞提示条。
 *
 * 数据还在：页面继续显示上一份成功快照（列表页的筛选 / 搜索也保持原样），
 * 只在内容上方加一条可重试的窄条。角色是 `status` 而不是 `alert` —— 它
 * 不是「整页不可用」，不该打断读屏正在读的内容。
 */
export function StaleBanner({
  lastSuccessAt,
  retrying,
  onRetry,
}: {
  /** 上一次成功响应的 UTC+8 时钟；未知时只显示标题。 */
  lastSuccessAt: string | null;
  retrying: boolean;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="public-status-stale-banner"
      className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-xs text-warning"
    >
      <span className="min-w-0 flex-1 leading-snug">
        {t("publicStatus.error.staleTitle")}
        {lastSuccessAt
          ? ` · ${t("publicStatus.error.lastSuccess", { time: lastSuccessAt })}`
          : null}
      </span>
      <Button
        variant="outline"
        size="xs"
        onClick={onRetry}
        disabled={retrying}
        className="shrink-0 border-warning/40 bg-transparent text-warning hover:bg-warning/10 hover:text-warning"
      >
        <RefreshCwIcon
          className={cn("icon-sm", retrying && "animate-spin")}
          aria-hidden="true"
        />
        {t("publicStatus.error.retry")}
      </Button>
    </div>
  );
}
