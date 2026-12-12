/**
 * 资源趋势图 tooltip 的视口避让（纯函数，不依赖 DOM）。
 *
 * 浮层由调用方渲染到 body（fixed 定位），所以卡片自身的 `overflow-hidden`
 * 永远裁不到它。这里只算坐标：默认贴指针右下方；右侧放不下就翻到左侧，
 * 下方放不下就翻到上方；最后无论怎么翻都夹在视口内。390 宽下浮层比视口窄，
 * 夹取后不会横向溢出，也不会贴边到看不清。
 *
 * 与 `availabilityTooltip.ts` 同一套边界规则，但锚点是指针而不是格子：
 * 格子可以「优先上方」，指针必须「优先右下」，否则浮层会盖住正在读的点。
 */

/** 浮层与指针之间留的空隙（px）。 */
export const RESOURCE_TOOLTIP_GAP = 12;
/** 浮层与视口边缘的最小距离（px）。 */
export const RESOURCE_TOOLTIP_MARGIN = 8;

export interface ResourceTooltipPointer {
  x: number;
  y: number;
}

export interface ResourceTooltipSize {
  width: number;
  height: number;
}

export interface ResourceTooltipViewport {
  width: number;
  height: number;
}

export interface ResourceTooltipPlacement {
  left: number;
  top: number;
  /** 浮层在指针右 / 左侧，仅用于 `data-side` 与排查。 */
  side: "right" | "left";
  /** 浮层在指针下 / 上方。 */
  vertical: "below" | "above";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function finite(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * 指针 → 浮层 fixed 坐标。
 *
 * - 水平：`x + gap` 放得下整个浮层就用右侧，否则翻到 `x - gap - width`；
 *   两边都放不下时选空间更大的一侧，再夹进 `[margin, viewport - margin - width]`；
 * - 竖直：同理优先下方，放不下翻上方，最后夹进视口；
 * - 浮层比视口还宽时贴左边，宽度由调用方的 `max-w` 收住（不会出现负坐标）。
 */
export function resourceTooltipPlacement(
  pointer: ResourceTooltipPointer,
  size: ResourceTooltipSize,
  viewport: ResourceTooltipViewport,
): ResourceTooltipPlacement {
  const gap = RESOURCE_TOOLTIP_GAP;
  const margin = RESOURCE_TOOLTIP_MARGIN;
  const px = finite(pointer.x);
  const py = finite(pointer.y);
  const width = Math.max(0, finite(size.width));
  const height = Math.max(0, finite(size.height));
  const viewportWidth = Math.max(1, finite(viewport.width, 1));
  const viewportHeight = Math.max(1, finite(viewport.height, 1));

  const roomRight = viewportWidth - margin - px - gap;
  const roomLeft = px - gap - margin;
  const side: "right" | "left" =
    roomRight >= width || (roomLeft < width && roomRight >= roomLeft)
      ? "right"
      : "left";
  const preferredLeft =
    side === "right" ? px + gap : px - gap - width;
  const left = clamp(
    preferredLeft,
    margin,
    viewportWidth - margin - width,
  );

  const roomBelow = viewportHeight - margin - py - gap;
  const roomAbove = py - gap - margin;
  const vertical: "below" | "above" =
    roomBelow >= height || (roomAbove < height && roomBelow >= roomAbove)
      ? "below"
      : "above";
  const preferredTop =
    vertical === "below" ? py + gap : py - gap - height;
  const top = clamp(
    preferredTop,
    margin,
    viewportHeight - margin - height,
  );

  return { left, top, side, vertical };
}
