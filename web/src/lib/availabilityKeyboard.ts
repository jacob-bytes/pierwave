/**
 * 可用率点阵的键盘移动（纯函数，不依赖 DOM）。
 *
 * 28 个格子不再各自 `tabIndex=0`：整条点阵只有一个停靠点，进入后由方向键
 * 在格子间移动。这里把「按了哪个键 → 下一个焦点下标」抽出来，方便用
 * `node --test` 覆盖首尾、回绕和无效输入；组件只负责把焦点真的移过去。
 *
 * - `ArrowRight` / `ArrowDown`：下一格；
 * - `ArrowLeft` / `ArrowUp`：上一格；
 * - `Home`：第一格；
 * - `End`：最后一格；
 * - 其它键：返回 `null`，不拦截（`Escape` 由浮层自己处理）。
 *
 * 按到两端时回绕，而不是停住：点阵是一条连续的时间轴，从最后一格继续
 * 按右键回到最早一格，比让焦点卡住更符合「方向键移动段」的预期。
 */
export function availabilityNextIndex(
  key: string,
  index: number,
  count: number,
): number | null {
  if (!Number.isInteger(count) || count <= 0) return null;
  const current =
    Number.isInteger(index) && index >= 0 && index < count ? index : 0;

  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (current + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}
