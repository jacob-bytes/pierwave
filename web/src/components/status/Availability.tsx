import type { PublicStatusServer } from "@/lib/api";
import {
  availabilityFill,
  availabilityPercentText,
  availabilityTone,
  weekAvailabilitySlots,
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
 * 卡片最底部的 7 格点阵：一格一个业务日，来源是 `buckets_7d`。
 *
 * 它和右侧的 `uptime_7d`、下方的「7 天可用率」是同一段时间。之前用
 * `buckets_24h`（24 个小时格）时，24 小时全 ≥95% 会全蓝，而 7 天平均可能是
 * 98.13%，看起来像「全蓝却不是 100%」——标签与格子说的不是同一件事。
 * 24 小时趋势在详情页已有，不在这里重复。
 *
 * 没有采样的日格画成图例里的「无数据」灰色；旧后端整个 `buckets_7d` 缺失时
 * 仍是 7 个灰格（`weekAvailabilitySlots` 保证不退回 24 格、也不整条消失）。
 * 每格对读屏隐藏，整组只报一条「{name} 的 7 天可用率」；日期与百分比在
 * `title` 里，鼠标悬停可逐日核对。
 */
export function AvailabilityStrip({
  server,
  className,
}: {
  server: PublicStatusServer;
  className?: string;
}) {
  const { t } = useI18n();
  const days = weekAvailabilitySlots(server.buckets_7d);

  return (
    <div
      role="group"
      data-slot="availability-strip"
      data-source="buckets_7d"
      aria-label={t("publicStatus.server.availabilityAria", {
        name: server.name,
      })}
      className={cn(
        "grid grid-cols-[repeat(7,minmax(0,1fr))] gap-0.5",
        className,
      )}
    >
      {days.map((day, index) => {
        const percent = availabilityPercentText(day.ratio);
        const tone = availabilityTone(day.ratio);
        return (
          <span
            // 固定 7 格；用日期 + 下标做 key，避免跨轮询时格子错位。
            key={`${day.day ?? "empty"}-${index}`}
            data-slot="availability-day"
            data-day={day.day ?? undefined}
            data-availability-tone={tone}
            aria-hidden="true"
            title={
              day.day === null
                ? t("publicStatus.availability.unknown")
                : percent === null
                  ? t("publicStatus.server.dayNoSampleTitle", { day: day.day })
                  : t("publicStatus.server.dayTitle", {
                      day: day.day,
                      percent,
                    })
            }
            className={cn(
              "h-1.5 min-w-0 rounded-[2px]",
              AVAILABILITY_BAR_CLASS[tone],
            )}
          />
        );
      })}
    </div>
  );
}
