import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export type EmptyStateProps = {
  /** 可选图标；用 lucide 图标组件，尺寸由组件控制（28px）。 */
  icon?: LucideIcon;
  /** 空态标题，必须说明「现在没有什么」。 */
  title: string;
  /** 可选说明，一句话告诉用户下一步；文案走 i18n，由调用方传入。 */
  description?: ReactNode;
  /**
   * 可选操作区。**最多一个动作**：空态只回答「现在没有什么 / 下一步做什么」，
   * 多个并排按钮会把注意力从事实本身移开。
   */
  action?: ReactNode;
  /** `sm` 用于表格单元格 / 紧凑卡片；`default` 用于独立卡片 / 页面。 */
  size?: "default" | "sm";
  /** 图标颜色：默认 muted；需要引导主操作时用 primary。 */
  tone?: "muted" | "primary";
  className?: string;
};

/**
 * 统一空态：图标 + 标题 + 说明 + 可选操作。
 *
 * 四态（loading / empty / error / 正常）里的 empty 一律用它，避免每页各写
 * 一套间距与字号。尺寸契约（用户端四页与错误态一致）：
 * - 图标 28px（`size-7`），标题 13–14px，描述 13px；
 * - 上下内边距 24–32px（`sm` 24 / `default` 32）；
 * - 最多一个动作按钮。
 *
 * 它只管排版，不读 i18n；文案由调用方传入，方便表格行内复用。
 */
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  size = "default",
  tone = "muted",
  className,
}: EmptyStateProps) {
  return (
    <div
      data-slot="empty-state"
      data-size={size}
      className={cn(
        "flex flex-col items-center justify-center gap-2.5 px-4 text-center",
        size === "sm" ? "py-6" : "py-8",
        className,
      )}
    >
      {Icon ? (
        <Icon
          aria-hidden="true"
          data-slot="empty-state-icon"
          className={cn(
            "size-7 shrink-0",
            tone === "primary" ? "text-primary" : "text-muted-foreground",
          )}
        />
      ) : null}
      <div className="max-w-sm space-y-1">
        <p
          data-slot="empty-state-title"
          className={cn(
            "font-medium leading-5",
            size === "sm" ? "text-[13px]" : "text-sm",
          )}
        >
          {title}
        </p>
        {description ? (
          <p
            data-slot="empty-state-description"
            className="text-[13px] leading-relaxed text-muted-foreground"
          >
            {description}
          </p>
        ) : null}
      </div>
      {action ? (
        <div data-slot="empty-state-action" className="mt-1 flex justify-center">
          {action}
        </div>
      ) : null}
    </div>
  );
}
