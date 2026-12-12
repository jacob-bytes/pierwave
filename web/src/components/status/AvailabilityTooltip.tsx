import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AVAILABILITY_BAR_CLASS } from "@/components/status/availabilityTone";
import { useI18n } from "@/i18n";
import {
  availabilityTooltipPlacement,
  type AvailabilityTooltipAnchor,
  type AvailabilityTooltipPlacement,
} from "@/lib/availabilityTooltip";
import type { AvailabilityTooltipState } from "@/components/status/useAvailabilityTooltip";
import { availabilityTone } from "@/lib/publicStatus";
import { cn } from "@/lib/utils";

/**
 * 卡片 / 详情条共用的即时浮层。
 *
 * 不走 Radix：一张卡有 28 个格子，28 个 `TooltipProvider` 实例既重，也会
 * 各自计时。这里每个容器只挂一个浮层，由容器的状态记录「当前悬停 / 聚焦
 * 的格子 + 它的矩形」；浮层通过 portal 挂到 body，用 `position: fixed`
 * 定位，所以不会被卡片的 `overflow-hidden` 裁掉，也不会被 28 个格子撑开。
 *
 * 键盘：整条点阵一个 roving tabindex，聚焦到当前格即打开；方向键移动、
 * Esc / blur 由调用方关闭。
 * 浮层本身 `pointer-events-none`，不会打断鼠标从格子移到别处。
 */

function anchorRect(element: HTMLElement): AvailabilityTooltipAnchor {
  const rect = element.getBoundingClientRect();
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
}

function viewportSize() {
  return { width: window.innerWidth, height: window.innerHeight };
}

export function AvailabilityTooltip({
  state,
  id,
  onDismiss,
}: {
  state: AvailabilityTooltipState | null;
  id: string;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const nodeRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef(0);
  // 坐标和格子 key 一起存：换格 / 关闭后旧坐标立即失效，不需要在 effect
  // 里同步 setState(null)，也不会拿上一格的坐标闪一下。
  const [placement, setPlacement] = useState<{
    key: string;
    value: AvailabilityTooltipPlacement;
  } | null>(null);
  const activePlacement =
    state !== null && placement?.key === state.key ? placement.value : null;

  // 先按内容量出浮层尺寸，再算坐标；visibility:hidden 仍占布局，能测到
  // offsetWidth/Height。useLayoutEffect 在绘制前完成，不会闪一下原点。
  useLayoutEffect(() => {
    if (state === null) return;
    const node = nodeRef.current;
    if (!node) return;
    setPlacement({
      key: state.key,
      value: availabilityTooltipPlacement(
        anchorRect(state.element),
        { width: node.offsetWidth, height: node.offsetHeight },
        viewportSize(),
      ),
    });
  }, [state]);

  // 首页的地球 / 字体 / 卡片仍可能在展开，格子会整体位移。只算一次坐标
  // 会让浮层停在旧位置；这里逐帧核对格子矩形，变了就重新定位。坐标相同
  // 时返回旧 state，不触发重渲染。
  useEffect(() => {
    if (state === null) return;
    const tick = () => {
      const node = nodeRef.current;
      if (!node || !state.element.isConnected) {
        frameRef.current = requestAnimationFrame(tick);
        return;
      }
      const next = availabilityTooltipPlacement(
        anchorRect(state.element),
        { width: node.offsetWidth, height: node.offsetHeight },
        viewportSize(),
      );
      setPlacement((current) =>
        current !== null &&
        current.key === state.key &&
        Math.abs(current.value.left - next.left) < 0.5 &&
        Math.abs(current.value.top - next.top) < 0.5 &&
        current.value.side === next.side
          ? current
          : { key: state.key, value: next },
      );
      frameRef.current = requestAnimationFrame(tick);
    };
    frameRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameRef.current);
  }, [state]);

  // 视口宽度变化后格子的布局位置会整体改变；关闭，避免浮层停在旧位置。
  // 滚动不关闭：键盘 Tab 到卡片底部时浏览器会先把格子滚进视口，滚动事件
  // 如果直接 dismiss，键盘用户会在浮层刚打开时看到它消失。上面的逐帧
  // 定位会跟着格子重算坐标，滚动过程中浮层仍然贴着当前格。
  useEffect(() => {
    if (state === null) return;
    const dismiss = () => onDismiss();
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("resize", dismiss);
    };
  }, [state, onDismiss]);

  if (state === null || typeof document === "undefined") return null;

  const tone = availabilityTone(state.ratio);
  const hasSamples = state.samples !== null && state.samples > 0;
  const samplesText = hasSamples
    ? state.samples === 1
      ? t("publicStatus.availability.tooltipSampleOne")
      : t("publicStatus.availability.tooltipSamples", {
          count: state.samples ?? 0,
        })
    : null;

  return createPortal(
    <div
      ref={nodeRef}
      id={id}
      role="tooltip"
      data-slot="availability-tooltip"
      data-side={activePlacement?.side}
      className={cn(
        // 与站内 tooltip 同一套 token：popover 底 + 前景色 + border，12px。
        "pointer-events-none fixed z-50 flex max-w-[calc(100vw-16px)] flex-col gap-0.5 rounded-md border border-border bg-popover px-2 py-1.5 text-xs leading-tight text-popover-foreground shadow-sm",
        "animate-in fade-in-0 zoom-in-95 duration-150 ease-out-soft",
        activePlacement?.side === "top" ? "origin-bottom" : "origin-top",
      )}
      style={{
        left: activePlacement?.left ?? 0,
        top: activePlacement?.top ?? 0,
        visibility: activePlacement === null ? "hidden" : "visible",
      }}
    >
      {state.title === null ? null : (
        <div
          data-slot="availability-tooltip-range"
          className="tnum whitespace-nowrap text-muted-foreground"
        >
          {state.title}
        </div>
      )}
      <div className="flex items-center gap-1.5 whitespace-nowrap">
        <span
          aria-hidden="true"
          data-slot="availability-tooltip-dot"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            AVAILABILITY_BAR_CLASS[tone],
          )}
        />
        {state.percentText === null ? (
          <span data-slot="availability-tooltip-value" className="text-muted-foreground">
            {t("publicStatus.availability.unknown")}
          </span>
        ) : (
          <span data-slot="availability-tooltip-value" className="tnum">
            {t("publicStatus.availability.tooltipOnline", {
              percent: state.percentText,
            })}
          </span>
        )}
        {hasSamples && state.percentText !== null ? (
          <span
            data-slot="availability-tooltip-samples"
            className="text-muted-foreground"
          >
            · {samplesText}
          </span>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
