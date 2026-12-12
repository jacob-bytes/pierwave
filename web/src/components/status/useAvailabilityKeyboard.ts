import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { availabilityNextIndex } from "@/lib/availabilityKeyboard";

/**
 * 可用率点阵的 roving tabindex。
 *
 * 容器里只有 `activeIndex` 那一格是 `tabIndex=0`，其余 `-1`。Tab 进入点阵
 * 时落在上次停过的格子（首次是第一格）；方向键 / Home / End 由容器统一
 * 处理，移动焦点后浮层通过格子的 `onFocus` 自动打开。
 *
 * `activeRef` 与 state 并行维护：焦点移动后立刻按键（同一帧内）时，
 * 闭包里的 state 可能还没提交，用 ref 能保证从当前焦点位置继续移动。
 */
export function useAvailabilityKeyboard(count: number) {
  const [activeIndex, setActiveIndex] = useState(0);
  const activeRef = useRef(0);
  const cells = useRef<Array<HTMLElement | null>>([]);
  // 每个下标一个稳定的 ref 回调：浮层打开 / 关闭会让点阵重渲染，若每次
  // 都返回新函数，React 会把 28 个格子的 ref 全部 detach 再 attach。
  const refCallbacks = useRef<Array<(node: HTMLElement | null) => void>>([]);

  // 数据从 28 格回退到 7 格、或空响应时，把焦点下标夹回有效范围。
  useEffect(() => {
    if (count <= 0) {
      activeRef.current = 0;
      setActiveIndex(0);
      return;
    }
    if (activeRef.current < count) return;
    activeRef.current = 0;
    setActiveIndex(0);
  }, [count]);

  const focusCell = useCallback(
    (index: number) => {
      if (count <= 0) return;
      const next = Math.min(Math.max(index, 0), count - 1);
      activeRef.current = next;
      setActiveIndex(next);
      cells.current[next]?.focus({ preventScroll: true });
    },
    [count],
  );

  /** 格子自己的 ref；按扁平下标存，跨天组也能直接聚焦。 */
  const setCellRef = useCallback((index: number) => {
    let callback = refCallbacks.current[index];
    if (callback === undefined) {
      callback = (node: HTMLElement | null) => {
        cells.current[index] = node;
      };
      refCallbacks.current[index] = callback;
    }
    return callback;
  }, []);

  /** 鼠标 / Tab 直接把焦点落到某一格时同步停靠点。 */
  const onCellFocus = useCallback((index: number) => {
    activeRef.current = index;
    setActiveIndex(index);
  }, []);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      const next = availabilityNextIndex(event.key, activeRef.current, count);
      if (next === null) return;
      // 方向键会滚动页面；点阵自己消费掉。
      event.preventDefault();
      focusCell(next);
    },
    [count, focusCell],
  );

  return { activeIndex, setCellRef, onCellFocus, onKeyDown };
}
