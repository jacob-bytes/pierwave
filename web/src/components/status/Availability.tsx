import { useId, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  AVAILABILITY_BAR_CLASS,
  AVAILABILITY_TEXT_CLASS,
} from "@/components/status/availabilityTone";
import { AvailabilityTooltip } from "@/components/status/AvailabilityTooltip";
import {
  useAvailabilityTooltip,
  type AvailabilityTooltipCell,
} from "@/components/status/useAvailabilityTooltip";
import { useAvailabilityKeyboard } from "@/components/status/useAvailabilityKeyboard";
import type { PublicStatusServer } from "@/lib/api";
import {
  availabilityFill,
  availabilityPercentText,
  availabilitySegmentPercentText,
  availabilityStripModel,
  availabilityTone,
  type AvailabilityStripCell,
} from "@/lib/publicStatus";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

// 色阶 token 拆到 `availabilityTone.ts` 避免与浮层互相 import；这里继续
// 转出，旧的 `@/components/status/Availability` 引用无需改动。
export {
  AVAILABILITY_BAR_CLASS,
  AVAILABILITY_TEXT_CLASS,
} from "@/components/status/availabilityTone";

/** 可用率的百分比；没有采样时只画一个破折号，不把「没有数据」写成 0%。 */
export function AvailabilityValue({ ratio }: { ratio: number | null }) {
  const { t } = useI18n();
  const percent = availabilityPercentText(ratio);
  if (percent === null) {
    return (
      <span
        className="text-xs text-muted-foreground"
        title={t("publicStatus.server.noSample")}
      >
        —
      </span>
    );
  }
  const tone = availabilityTone(ratio);
  const filled = availabilityFill(ratio);
  return (
    <span
      data-availability-tone={tone}
      className="inline-flex min-w-0 items-center gap-1.5"
    >
      <span
        className={cn(
          "tnum text-xs font-medium",
          AVAILABILITY_TEXT_CLASS[tone],
        )}
      >
        {percent}%
      </span>
      {/* 色盲友好：颜色之外再用填充长度表达同一档数据；文本已经承载数值，
          这条 1px 条对读屏隐藏，避免重复播报。 */}
      <span
        aria-hidden="true"
        className="h-1 w-10 shrink-0 overflow-hidden rounded-full bg-muted-foreground/20"
      >
        <span
          className={cn(
            "block h-full rounded-full",
            AVAILABILITY_BAR_CLASS[tone],
          )}
          style={{ width: `${filled}%`, minWidth: filled > 0 ? 2 : undefined }}
        />
      </span>
    </span>
  );
}

/**
 * 卡片最底部的可用率点阵：新后端固定 28 格（7 天 × 4 个 6 小时段），
 * 来源是 `buckets_7d_6h`。
 *
 * 它和右侧的 `uptime_7d`、下方的「7 天可用率」是同一段时间。每天 4 格，
 * 天与天之间 2px、段与段之间 1px；没有采样的段画成图例里的「无数据」灰格。
 *
 * 旧后端没有 `buckets_7d_6h` 时回退到 `buckets_7d` 的 7 个日格（不把日值
 * 复制成 4 段，避免捏造 6 小时粒度）；两个字段都没有时画 28 个灰格，
 * 点阵不整条消失，也不会塌回 7 格改变卡片几何。
 *
 * 整条点阵只有一个键盘停靠点（roving tabindex）：Tab 进来落在第一格，
 * 方向键在 28 格之间移动，Home / End 到首尾，Esc 关闭浮层。每格仍有完整
 * `aria-label`；鼠标进入 / 键盘聚焦立即用容器里的唯一浮层显示「时段 +
 * 在线 x% / 无数据」，移出 / blur 关闭。不再使用原生 `title`，避免延迟提示
 * 与浮层叠成两份。
 */
export function AvailabilityStrip({
  server,
  className,
}: {
  server: PublicStatusServer;
  className?: string;
}) {
  const { t } = useI18n();
  const tooltipId = useId();
  const {
    open,
    show,
    hide,
    onKeyDown: onTooltipKeyDown,
  } = useAvailabilityTooltip();
  const model = availabilityStripModel(
    server.buckets_7d_6h,
    server.buckets_7d,
  );
  // 数据从 28 格回退到 7 格时，hook 内部会把停靠下标夹回有效范围。
  const keyboard = useAvailabilityKeyboard(model.cells.length);
  const isSegment = model.granularity === "6h";
  const ariaKey =
    model.source === "buckets_7d"
      ? "publicStatus.server.availabilityAriaDaily"
      : "publicStatus.server.availabilityAria";

  // 按天分组：外层 7 列（2px 天间距），内层 4 列（1px 段间距）。
  // 回退到日桶时每天只有 1 格，外层的 2px 仍保持不变。
  const groups: AvailabilityStripCell[][] = [];
  for (let index = 0; index < model.cells.length; index += model.cellsPerDay) {
    groups.push(model.cells.slice(index, index + model.cellsPerDay));
  }

  const cellKey = (
    cell: AvailabilityStripCell,
    dayIndex: number,
    segmentIndex: number,
  ): string => `${cell.day ?? "empty"}-${dayIndex}-${segmentIndex}`;

  /** 格子自己的读屏文案：时段 + 在线比例 / 无数据，和浮层内容同源。 */
  const cellAriaLabel = (cell: AvailabilityStripCell): string => {
    const label = cell.range ?? cell.day;
    if (label === null) return t("publicStatus.availability.unknown");
    const percent = isSegment
      ? availabilitySegmentPercentText(cell.ratio)
      : availabilityPercentText(cell.ratio);
    return percent === null
      ? t("publicStatus.server.dayNoSampleTitle", { day: label })
      : t("publicStatus.server.dayTitle", { day: label, percent });
  };

  const cellTooltip = (cell: AvailabilityStripCell): AvailabilityTooltipCell => ({
    title: cell.range ?? cell.day,
    percentText: isSegment
      ? availabilitySegmentPercentText(cell.ratio)
      : availabilityPercentText(cell.ratio),
    ratio: cell.ratio,
    samples: cell.samples,
  });

  // 两个键盘处理器各管一段：Esc 归浮层（并阻止冒泡到外层对话框），
  // 方向键 / Home / End 归 roving tabindex。
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    onTooltipKeyDown(event);
    if (event.key === "Escape") return;
    keyboard.onKeyDown(event);
  };

  return (
    <div
      role="group"
      data-slot="availability-strip"
      data-source={model.source}
      data-granularity={model.granularity}
      aria-label={t(ariaKey, { name: server.name })}
      className={cn("grid grid-cols-7 gap-[2px]", className)}
      onKeyDown={handleKeyDown}
      onMouseLeave={() => hide()}
    >
      {groups.map((group, dayIndex) => (
        <div
          // 固定 7 个天组；用日期 + 下标做 key，避免跨轮询时格子错位。
          key={`${group[0]?.day ?? "empty"}-${dayIndex}`}
          data-slot="availability-day"
          data-day={group[0]?.day ?? undefined}
          className={cn(
            "grid min-w-0",
            isSegment ? "grid-cols-4 gap-px" : "grid-cols-1",
          )}
        >
          {group.map((cell, segmentIndex) => {
            const tone = availabilityTone(cell.ratio);
            const key = cellKey(cell, dayIndex, segmentIndex);
            // 扁平下标：方向键沿 28 格顺序移动，跨天组也不断开。
            const flatIndex = dayIndex * model.cellsPerDay + segmentIndex;
            return (
              <span
                key={key}
                data-slot="availability-cell"
                role="img"
                data-day={cell.day ?? undefined}
                data-range={cell.range ?? undefined}
                data-availability-tone={tone}
                ref={keyboard.setCellRef(flatIndex)}
                tabIndex={flatIndex === keyboard.activeIndex ? 0 : -1}
                aria-label={cellAriaLabel(cell)}
                aria-describedby={open?.key === key ? tooltipId : undefined}
                onMouseEnter={(event) =>
                  show(key, cellTooltip(cell), event.currentTarget)
                }
                onFocus={(event) => {
                  keyboard.onCellFocus(flatIndex);
                  show(key, cellTooltip(cell), event.currentTarget);
                }}
                onMouseLeave={() => hide(key)}
                onBlur={() => hide(key)}
                className={cn(
                  "h-1.5 min-w-0 cursor-default rounded-[2px] outline-none",
                  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
                  AVAILABILITY_BAR_CLASS[tone],
                )}
              />
            );
          })}
        </div>
      ))}
      <AvailabilityTooltip state={open} id={tooltipId} onDismiss={() => hide()} />
    </div>
  );
}
