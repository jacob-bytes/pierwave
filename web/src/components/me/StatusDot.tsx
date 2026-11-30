import { cn } from "@/lib/utils";
import { STATUS_TONE_META, type StatusTone } from "@/lib/serverStatusDot";

/**
 * 下拉选项左侧的状态点。
 *
 * 颜色 / 呼吸来自 `STATUS_TONE_META`：绿色（在线）呼吸，琥珀 / 红 / 灰静止。
 * 点本身带 `role="img"` + `aria-label`；没有可见状态文字的入口（转发服务器）
 * 还要在选项文本里补一份 `sr-only`，否则 option 的无障碍名称里没有状态。
 */
export function StatusDot({
  tone,
  label,
  className,
}: {
  tone: StatusTone;
  /** 已翻译的状态名，例如「全部在线」「状态未知」。 */
  label: string;
  className?: string;
}) {
  const meta = STATUS_TONE_META[tone];
  return (
    <span
      role="img"
      aria-label={label}
      data-slot="status-dot"
      data-status-tone={tone}
      className={cn(
        "size-2 shrink-0 rounded-full",
        meta.dotClass,
        meta.breathe && "status-breathe",
        className,
      )}
    />
  );
}
