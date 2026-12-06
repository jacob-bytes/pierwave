import type { PublicStatusServer } from "@/lib/api";
import {
  availabilityFill,
  availabilityPercentText,
  availabilitySegmentPercentText,
  availabilityStripModel,
  availabilityTone,
  type AvailabilityStripCell,
  type AvailabilityTone,
} from "@/lib/publicStatus";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/** 四种色阶共用一份 token 映射，图例、卡片和表格不会各写一套。 */
export const AVAILABILITY_BAR_CLASS: Record<AvailabilityTone, string> = {
  ok: "bg-primary",
  warn: "bg-warning",
  down: "bg-destructive",
  // 两端都只调 alpha，不引入新色相。
  // 亮色 20% 对白卡只有 1.31:1；75% 白卡实测 3.37:1，
  // 异常卡的 muted/40 底约 3.19:1，仍刚过 3:1，也是图例里最低一档的灰。
  // 深色 20% 在卡片底上 1.37:1；60% 合成后 3.16–3.27:1。
  unknown: "bg-muted-foreground/75 dark:bg-muted-foreground/60",
};

export const AVAILABILITY_TEXT_CLASS: Record<AvailabilityTone, string> = {
  ok: "text-foreground",
  warn: "text-warning",
  down: "text-destructive",
  unknown: "text-muted-foreground",
};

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
 * 点阵不整条消失，也不会塌回 7 格改变卡片几何。每格对读屏隐藏，整组只报
 * 一条「7 天可用率，每 6 小时一格」；时间与百分比在 `title` 里。
 */
export function AvailabilityStrip({
  server,
  className,
}: {
  server: PublicStatusServer;
  className?: string;
}) {
  const { t } = useI18n();
  const model = availabilityStripModel(
    server.buckets_7d_6h,
    server.buckets_7d,
  );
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

  const cellTitle = (cell: AvailabilityStripCell): string => {
    const label = cell.range ?? cell.day;
    if (label === null) return t("publicStatus.availability.unknown");
    const percent = isSegment
      ? availabilitySegmentPercentText(cell.ratio)
      : availabilityPercentText(cell.ratio);
    return percent === null
      ? t("publicStatus.server.dayNoSampleTitle", { day: label })
      : t("publicStatus.server.dayTitle", { day: label, percent });
  };

  return (
    <div
      role="group"
      data-slot="availability-strip"
      data-source={model.source}
      data-granularity={model.granularity}
      aria-label={t(ariaKey, { name: server.name })}
      className={cn("grid grid-cols-7 gap-[2px]", className)}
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
            return (
              <span
                key={`${cell.day ?? "empty"}-${segmentIndex}`}
                data-slot="availability-cell"
                data-day={cell.day ?? undefined}
                data-range={cell.range ?? undefined}
                data-availability-tone={tone}
                aria-hidden="true"
                title={cellTitle(cell)}
                className={cn(
                  "h-1.5 min-w-0 rounded-[2px]",
                  AVAILABILITY_BAR_CLASS[tone],
                )}
              />
            );
          })}
        </div>
      ))}
    </div>
  );
}
