import { useId, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { AVAILABILITY_BAR_CLASS } from "@/components/status/availabilityTone";
import { AvailabilityTooltip } from "@/components/status/AvailabilityTooltip";
import {
  useAvailabilityTooltip,
  type AvailabilityTooltipCell,
} from "@/components/status/useAvailabilityTooltip";
import { useAvailabilityKeyboard } from "@/components/status/useAvailabilityKeyboard";
import { useI18n } from "@/i18n";
import type {
  PublicStatusDayBucket,
  PublicStatusSegmentBucket,
} from "@/lib/api";
import {
  availabilityPercentText,
  availabilitySegmentPercentText,
  availabilityStripModel,
  availabilityTone,
  type AvailabilityStripCell,
} from "@/lib/publicStatus";
import { cn } from "@/lib/utils";

/**
 * ② 底部的 7 天条：`近 7 天 · 每 6 小时` + 28 个等宽段格。
 *
 * 数据与卡片底部点阵同源（`availabilityStripModel`）：新后端优先用
 * `buckets_7d_6h`，最近 7 个 UTC+8 业务日 × 4 个 6 小时段 = 28 格；
 * 每天 4 格、天间 2px、段间 1px。整条只有一个键盘停靠点（roving
 * tabindex），方向键 / Home / End 移动；每格带完整 `aria-label`，悬停 /
 * 聚焦用容器里的唯一浮层即时显示「12/05 06:00–12:00 + 在线 83.3%」，
 * 不再使用会延迟的原生 `title`。
 *
 * 旧后端没有 `buckets_7d_6h` 时回退到 `buckets_7d` 的 7 个日格，保留原有
 * 日文案（`2026-12-05 · 98.13%` /「无采样」）与 `sr-only` 列表；日格没有
 * 采样仍画斜线，不把「没有采样」读成「全天中断」。
 *
 * 两个字段都没有时整条隐藏（沿用旧版行为），不占据卡片底部空间。
 */

export function AvailabilityDays({
  buckets6h,
  buckets7d,
  className,
}: {
  /** `buckets_7d_6h`：新后端的 6 小时段桶，固定 28 项。 */
  buckets6h?:
    | readonly (PublicStatusSegmentBucket | null | undefined)[]
    | null;
  /** `buckets_7d`：旧后端的日桶；没有 6 小时字段时回退到 7 格。 */
  buckets7d?: readonly (PublicStatusDayBucket | null | undefined)[] | null;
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
  const model = availabilityStripModel(buckets6h, buckets7d);
  const keyboard = useAvailabilityKeyboard(model.cells.length);
  // `none` = 新旧字段都没有（旧后端 / 空响应）：整条隐藏，保持原行为。
  if (model.source === "none") return null;

  const isSegment = model.granularity === "6h";
  // 按天分组：外层 7 列（2px 天间距），内层 4 列（1px 段间距）；
  // 回退到日桶时每天 1 格，外层 2px 仍保持不变。
  const groups: AvailabilityStripCell[][] = [];
  for (let index = 0; index < model.cells.length; index += model.cellsPerDay) {
    groups.push(model.cells.slice(index, index + model.cellsPerDay));
  }

  const cellKey = (
    cell: AvailabilityStripCell,
    dayIndex: number,
    segmentIndex: number,
  ): string => `${cell.day ?? "empty"}-${dayIndex}-${segmentIndex}`;

  const cellAriaLabel = (cell: AvailabilityStripCell): string => {
    if (isSegment) {
      // 段格与卡片完全同文案：`{时段} · 在线 {percent}%` / `{时段} · 无数据`。
      if (cell.range === null) return t("publicStatus.availability.unknown");
      const percent = availabilitySegmentPercentText(cell.ratio);
      return percent === null
        ? t("publicStatus.server.dayNoSampleTitle", { day: cell.range })
        : t("publicStatus.server.dayTitle", {
            day: cell.range,
            percent,
          });
    }
    // 旧后端的日格沿用原有文案：日期 + 当日百分比；无采样写「无采样」。
    const percent = availabilityPercentText(cell.ratio);
    return cell.day === null || percent === null
      ? t("publicStatus.detail.noSample")
      : t("publicStatus.detail.dayTitle", {
          day: cell.day,
          percent,
        });
  };

  const cellTooltip = (cell: AvailabilityStripCell): AvailabilityTooltipCell => ({
    title: cell.range ?? cell.day,
    percentText: isSegment
      ? availabilitySegmentPercentText(cell.ratio)
      : availabilityPercentText(cell.ratio),
    ratio: cell.ratio,
    samples: cell.samples,
  });

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    onTooltipKeyDown(event);
    if (event.key === "Escape") return;
    keyboard.onKeyDown(event);
  };

  return (
    <div
      data-slot="detail-days"
      data-source={model.source}
      data-granularity={model.granularity}
      className={cn(
        // 390 放不下时整条换行（标签一行、点阵一行），点阵本身仍是完整的一条。
        "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1",
        className,
      )}
      onKeyDown={handleKeyDown}
      onMouseLeave={() => hide()}
    >
      <span
        data-slot="detail-days-label"
        className="shrink-0 text-[11px] text-muted-foreground"
      >
        {t(
          isSegment
            ? "publicStatus.detail.last7Days6h"
            : "publicStatus.detail.last7Days",
        )}
      </span>
      <div
        role="group"
        aria-label={t(
          isSegment
            ? "publicStatus.detail.segmentAvailabilityAria"
            : "publicStatus.detail.dayAvailabilityAria",
        )}
        data-slot="detail-days-strip"
        className={cn(
          // 7 个天组 × 等分；basis 让空间不足时整条换行，grid 保证不拆行。
          "grid min-w-0 flex-1 basis-[200px] grid-cols-7 gap-[2px]",
        )}
      >
        {groups.map((group, dayIndex) => (
          <div
            // 固定 7 个天组；日期 + 下标做 key，避免跨轮询时格子错位。
            key={`${group[0]?.day ?? "empty"}-${dayIndex}`}
            data-slot="detail-days-day"
            data-day={group[0]?.day ?? undefined}
            className={cn(
              "grid min-w-0",
              isSegment ? "grid-cols-4 gap-px" : "grid-cols-1",
            )}
          >
            {group.map((cell, segmentIndex) => {
              const tone = availabilityTone(cell.ratio);
              const key = cellKey(cell, dayIndex, segmentIndex);
              const flatIndex = dayIndex * model.cellsPerDay + segmentIndex;
              // 段格与卡片一致：unknown 走灰格 token。
              // 日格回退保留原来的斜线：没有采样既不是 0%，也不换一套新颜色。
              const striped = tone === "unknown" && !isSegment;
              return (
                <span
                  key={key}
                  data-slot="detail-days-cell"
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
                    striped ? "" : AVAILABILITY_BAR_CLASS[tone],
                  )}
                  style={
                    striped
                      ? {
                          backgroundImage:
                            "repeating-linear-gradient(45deg, color-mix(in oklab, var(--muted-foreground) 32%, transparent) 0 1px, transparent 1px 5px)",
                        }
                      : undefined
                  }
                />
              );
            })}
          </div>
        ))}
      </div>
      <ul className="sr-only">
        {model.cells.map((cell, index) => (
          <li key={`sr-day-${cell.day ?? "empty"}-${index}`}>
            {cellAriaLabel(cell)}
          </li>
        ))}
      </ul>
      <AvailabilityTooltip state={open} id={tooltipId} onDismiss={() => hide()} />
    </div>
  );
}
