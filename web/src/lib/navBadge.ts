/**
 * 侧栏计数角标的纯逻辑：0 / 非法值隐藏，超过 99 收成 `99+`。
 *
 * 单独放在 `lib/` 是为了 `node --test` 能覆盖 0、负数、小数与上限，
 * 不用在 DOM 里测一个只是加减法的条件。
 */
export const NAV_BADGE_MAX = 99;

/** `null` = 不显示角标；否则返回角标文本。 */
export function pendingOrderBadge(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  const whole = Math.floor(count);
  if (whole <= 0) return null;
  return whole > NAV_BADGE_MAX ? `${NAV_BADGE_MAX}+` : String(whole);
}
