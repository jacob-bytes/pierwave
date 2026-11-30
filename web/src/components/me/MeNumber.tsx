import { cn } from "@/lib/utils";
import {
  ME_METRIC_UNIT_CLASS,
  ME_METRIC_VALUE_CLASS,
  splitByteValue,
} from "@/lib/meNumbers";

/**
 * 用户门户的流量 / 额度数字：数字 22px semibold tabular-nums，
 * 单位 12px muted。数值与单位分开是为了让「GB」永远比数字轻一档，
 * 而不是把整串 `24.7 GB` 放大。
 */
export function MeNumber({
  text,
  className,
  valueClassName,
  unitClassName,
  slot = "me-number",
}: {
  text: string;
  className?: string;
  valueClassName?: string;
  unitClassName?: string;
  slot?: string;
}) {
  const { value, unit } = splitByteValue(text);

  return (
    <span
      data-slot={slot}
      className={cn("inline-flex flex-wrap items-baseline gap-x-1", className)}
    >
      <b data-slot="me-number-value" className={cn(ME_METRIC_VALUE_CLASS, valueClassName)}>
        {value}
      </b>
      {unit ? (
        <span
          data-slot="me-number-unit"
          className={cn(ME_METRIC_UNIT_CLASS, unitClassName)}
        >
          {unit}
        </span>
      ) : null}
    </span>
  );
}
