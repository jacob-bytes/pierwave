import { useCallback, useRef } from "react";

/**
 * 弹窗关闭后把焦点还给触发元素。
 *
 * Radix 的 FocusScope 会在卸载的 `setTimeout(0)` 里恢复焦点，但在 React
 * StrictMode 下会先经历一次「假卸载 / 重挂载」：第二次挂载时记录的
 * previouslyFocusedElement 已经是弹窗内部节点，真正关闭时它已从 DOM 移除，
 * 焦点最终落到 `<body>`。这里在两次 `requestAnimationFrame` 之后再还一次，
 * 晚于 Radix 的 timeout，也晚于 StrictMode 的重挂载。
 *
 * 触发元素在关闭时已被删除（例如删除了一行、或者它所在的整块提示被收起）
 * 时，回退到调用方给的 fallback。回退在动画帧里才判断——状态更新与 DOM 卸载
 * 可能发生在同一个事件之后，调用瞬间连接着不代表两帧后还在。
 */
/** 焦点回退的选择：优先仍挂在 DOM 上的触发元素，其次调用方给的 fallback。 */
export function pickConnectedFocusTarget<T extends { isConnected: boolean }>(
  primary: T | null | undefined,
  backup: T | null | undefined,
): T | null {
  if (primary?.isConnected) return primary;
  if (backup?.isConnected) return backup;
  return null;
}

export function useFocusReturn<T extends HTMLElement = HTMLElement>() {
  const target = useRef<T | null>(null);

  const remember = useCallback((element: T | null) => {
    target.current = element;
  }, []);

  /** 直接用在 `onClick` 上：记住被点的触发元素。 */
  const rememberFromEvent = useCallback(
    (event: { currentTarget: T }) => {
      target.current = event.currentTarget;
    },
    [],
  );

  const restore = useCallback((fallback?: T | null) => {
    const primary = target.current;
    const backup = fallback ?? null;
    if (!primary && !backup) return;
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        pickConnectedFocusTarget(primary, backup)?.focus({
          preventScroll: true,
        });
      });
    });
  }, []);

  return { remember, rememberFromEvent, restore };
}
