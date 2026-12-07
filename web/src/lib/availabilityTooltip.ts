/**
 * 可用率格子的浮层定位（纯函数，不依赖 DOM）。
 *
 * 格子本身只有 6px 高，浮层默认挂在格子上方、贴住格子；视口顶部放不下
 * 就翻到下方，左右永远夹在视口内（390 宽下也不会溢出）。卡片是
 * `overflow-hidden`，所以浮层由调用方渲染到 body（fixed 定位），这里只算
 * 坐标，方便用 `node --test` 覆盖边界。
 */

/** 浮层与格子之间留的竖直空隙（px）。 */
export const AVAILABILITY_TOOLTIP_GAP = 6;

/** 浮层与视口边缘的最小距离（px）。 */
export const AVAILABILITY_TOOLTIP_MARGIN = 8;

/** 一个格子的视口矩形；与 `DOMRect` 同形，但不依赖 DOM 类型。 */
export interface AvailabilityTooltipAnchor {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** 浮层自身量出来的尺寸（px）。 */
export interface AvailabilityTooltipSize {
  width: number;
  height: number;
}

/** 视口尺寸（px）；移动端取 `window.innerWidth / innerHeight`。 */
export interface AvailabilityTooltipViewport {
  width: number;
  height: number;
}

/** 浮层在格子上方还是下方；只用于 `data-side` 与轻微动画。 */
export type AvailabilityTooltipSide = "top" | "bottom";

export interface AvailabilityTooltipPlacement {
  left: number;
  top: number;
  side: AvailabilityTooltipSide;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/**
 * 计算浮层的 fixed 坐标。
 *
 * - 优先上方：格子顶部放得下整个浮层时用 `top`；
 * - 否则下方放得下就用 `bottom`；
 * - 上下都放不下（矮窗口 / 键盘弹出）时选空间更大的一侧，再把坐标夹回
 *   视口内，宁可压住格子一点，也不让浮层跑出屏幕；
 * - 水平方向以格子中心对齐，左右夹到 `[8, width - 8 - 浮层宽]`；
 *   浮层比视口还宽时以 8px 贴左边，宽度由 CSS 的 `max-w` 收住。
 *
 * 所有入参都按只读处理，函数不修改调用方对象。
 */
export function availabilityTooltipPlacement(
  anchor: AvailabilityTooltipAnchor,
  size: AvailabilityTooltipSize,
  viewport: AvailabilityTooltipViewport,
): AvailabilityTooltipPlacement {
  const margin = AVAILABILITY_TOOLTIP_MARGIN;
  const gap = AVAILABILITY_TOOLTIP_GAP;

  const left = clamp(
    anchor.left + anchor.width / 2 - size.width / 2,
    margin,
    viewport.width - margin - size.width,
  );

  const roomAbove = anchor.top - gap - margin;
  const roomBelow = viewport.height - margin - anchor.bottom - gap;
  const fitsAbove = roomAbove >= size.height;
  const fitsBelow = roomBelow >= size.height;

  const side: AvailabilityTooltipSide = fitsAbove
    ? "top"
    : fitsBelow
      ? "bottom"
      : roomAbove >= roomBelow
        ? "top"
        : "bottom";

  const preferredTop =
    side === "top"
      ? anchor.top - gap - size.height
      : anchor.bottom + gap;
  const top = clamp(
    preferredTop,
    margin,
    viewport.height - margin - size.height,
  );

  return { left, top, side };
}
