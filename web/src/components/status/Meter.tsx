import {
  AVAILABILITY_BAR_CLASS,
  AVAILABILITY_TEXT_CLASS,
} from "@/components/status/Availability";
import type { AvailabilityTone, CpuTone } from "@/lib/publicStatus";
import { cn } from "@/lib/utils";

/** CPU 的三档填充色：只换颜色，不新增色相；文字始终保持前景色。 */
const CPU_FILL_CLASS: Record<CpuTone, string> = {
  ok: "bg-primary",
  warn: "bg-warning",
  severe: "bg-destructive",
};

/**
 * 卡片里的一个指标：标签与数值一行（左标签、右加粗数值），4px 细进度条，
 * 条下是原始值小字。与参考项目的 `Meter` 同构。
 *
 * 两种形态：
 * - `percent`：有分母的百分比（CPU、内存、硬盘、可用率）；
 * - `value`：直接展示的原始值、不画进度条。CPU 未知时用它显示 `—`，
 *   空出的 4px 用等高占位撑住，同一行的副行 / 相邻指标底部仍然对齐。
 *
 * 可用率越低越差，不能套用资源占用「越高越红」的阈值，所以由调用方用
 * `tone` 指定色阶，与图例、24 格条共用同一份映射。CPU 的 80 / 95 阈值
 * 则由调用方通过 `fillTone` 传入 —— **只改进度条填充色，数值保持前景色**。
 */
export function Meter({
  label,
  percent,
  percentLabel,
  value,
  foot,
  footTitle,
  emptyLabel,
  tone,
  fillTone,
  muted,
}: {
  label: string;
  /** 0..100；`null` 表示没有采样。与 `value` 二选一。 */
  percent?: number | null;
  /**
   * 百分比的可选展示文本（不含 `%`），用于需要保留小数的可用率；
   * 进度条仍用 `percent` 的整数比例。
   */
  percentLabel?: string | null;
  /** 直接展示的原始值（CPU 未知时的 `—`）；提供时不画进度条。 */
  value?: string;
  foot: string;
  footTitle?: string;
  /** `percent` 为 `null` 时的占位文案。 */
  emptyLabel: string;
  tone?: AvailabilityTone;
  /**
   * 资源占用（CPU）的填充色阶：只改进度条颜色，数值文字保持前景色。
   * 与 `tone` 互斥；`tone` 是可用率色阶，两者语义不同。
   */
  fillTone?: CpuTone;
  /** 数值本身是占位符（例如「—」）时用次要色，不冒充真实读数。 */
  muted?: boolean;
}) {
  const hasValue = value !== undefined;
  const missing = !hasValue && (percent === null || percent === undefined);
  const filled =
    percent === null || percent === undefined
      ? 0
      : Math.min(100, Math.max(0, percent));
  const autoSevere = !missing && !tone && fillTone === undefined && filled >= 90;
  const autoBusy = !missing && !tone && fillTone === undefined && filled >= 75;
  const percentText = missing
    ? "—"
    : percentLabel !== undefined && percentLabel !== null
      ? `${percentLabel}%`
      : `${filled < 10 ? filled.toFixed(1) : filled.toFixed(0)}%`;
  const display = hasValue ? value : percentText;

  const valueClass = muted
    ? "text-muted-foreground"
    : hasValue
      ? "text-foreground"
      : missing
        ? "text-muted-foreground"
        : tone
          ? AVAILABILITY_TEXT_CLASS[tone]
          : fillTone
            ? "text-foreground"
            : autoSevere
              ? "text-destructive"
              : autoBusy
                ? "text-warning"
                : "text-foreground";

  const fillClass = fillTone
    ? CPU_FILL_CLASS[fillTone]
    : tone
      ? AVAILABILITY_BAR_CLASS[tone]
      : autoSevere
        ? "bg-destructive"
        : autoBusy
          ? "bg-warning"
          : "bg-primary";

  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <span
          data-slot="meter-label"
          className="truncate text-xs text-muted-foreground"
        >
          {label}
        </span>
        <span
          data-slot="meter-value"
          data-meter-missing={missing ? "true" : "false"}
          className={cn("tnum shrink-0 text-xs font-medium", valueClass)}
        >
          {display}
        </span>
      </div>

      {hasValue ? (
        // 等高占位：没有进度条时，同一行另一块的条下原始值仍要对齐。
        <div
          data-slot="meter-bar-spacer"
          className="mt-2 h-2 dark:h-1"
          aria-hidden="true"
        />
      ) : (
        <div
          role="progressbar"
          data-slot="meter-bar"
          data-meter-percent={filled}
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          {...(missing
            ? { "aria-valuetext": emptyLabel }
            : {
                "aria-valuenow": Math.round(filled),
                "aria-valuetext": percentText,
              })}
          className="mt-2 h-2 w-full overflow-hidden rounded-full bg-muted-foreground/20 dark:h-1"
        >
          <div
            data-slot="meter-fill"
            data-meter-tone={fillTone ?? tone ?? "auto"}
            className={cn(
              "h-full rounded-full transition-[width] duration-200",
              // 0.2% 的填充不到一个像素，浏览器会画成看不见的毛边；
              // 给一个 3px 下限，让「几乎没有」至少还是「有一点」。
              filled > 0 && "min-w-[3px]",
              fillClass,
            )}
            style={{ width: `${filled}%` }}
          />
        </div>
      )}

      <div
        data-slot="meter-foot"
        className="tnum mt-1.5 truncate text-xs text-muted-foreground"
        title={footTitle ?? foot}
      >
        {foot}
      </div>
    </div>
  );
}
