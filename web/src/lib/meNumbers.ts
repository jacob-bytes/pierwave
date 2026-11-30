/**
 * 用户门户的流量 / 额度数字排版。
 *
 * 纯函数只负责把 `formatBytes` 的字符串拆成数值与单位；组件据此把数字
 * 固定为 22px semibold tabular-nums，单位降到 12px muted。放在 lib 里是
 * 为了让 `node --test` 能直接覆盖拆分规则，不依赖 React / i18n。
 */
export interface ByteParts {
  value: string;
  unit: string;
}

const UNIT_RE = /^(.+?)\s+(B|KB|MB|GB|TB|PB)$/;

/** `24.7 GB` → `{ value: "24.7", unit: "GB" }`；`不限` / `—` 原样保留。 */
export function splitByteValue(text: string): ByteParts {
  const match = UNIT_RE.exec(text);
  if (!match) return { value: text, unit: "" };
  return { value: match[1], unit: match[2] };
}

/** 全站用户门户唯一的指标数字字阶。 */
export const ME_METRIC_VALUE_CLASS =
  "text-[22px] leading-none font-semibold tracking-[-0.02em] tabular-nums";

/** 数字后的单位：12px、常规字重、muted。 */
export const ME_METRIC_UNIT_CLASS =
  "text-xs font-normal tracking-normal text-muted-foreground";
