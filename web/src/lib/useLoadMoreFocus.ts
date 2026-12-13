import { useEffect, useRef } from "react";

/**
 * 「加载更多」翻到最后一页时，按钮会被替换成「已全部加载」。
 *
 * 如果只是把按钮卸载，焦点会掉回 `<body>`，键盘 / 读屏用户不知道列表是否
 * 已经到底。这个 hook 在 `hasNext` 从 true 变为 false 时，把焦点移到调用方
 * 绑定的状态节点（该节点必须是 `tabIndex={-1}` 或本身可聚焦）。
 *
 * 只在焦点确实落在 body 上时接管：用户已经主动点去别处时不抢焦点。
 * 初始就是最后一页（没有按钮可点）也不移动焦点。
 */
export function useLoadMoreFocus<
  T extends HTMLElement = HTMLElement,
>(hasNext: boolean) {
  const statusRef = useRef<T | null>(null);
  const previousHasNext = useRef(hasNext);

  useEffect(() => {
    const wasLoadingMore = previousHasNext.current;
    previousHasNext.current = hasNext;
    if (!wasLoadingMore || hasNext) return;
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    // 按钮卸载后浏览器通常把 activeElement 退回 body；部分浏览器会短暂
    // 保留已断开的节点，同样算「焦点丢失」，一并接管。
    if (
      active !== null &&
      active !== document.body &&
      active.isConnected
    ) {
      return;
    }
    statusRef.current?.focus({ preventScroll: true });
  }, [hasNext]);

  return statusRef;
}
