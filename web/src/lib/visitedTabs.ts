/**
 * 「首次激活才挂载，之后保留状态」的 tab 访问记录。
 *
 * 设置页与日志页都只在首次切到某个 tab 时挂载内容（避免一进页面就并发
 * 请求所有 tab 的接口）；已访问过的 tab 继续保留在 DOM 里，切走再切回时
 * 筛选、分页与表单草稿都不丢。纯函数便于单测。
 */

/** 记录一次 tab 访问；已访问过时返回原数组，避免无意义重渲染。 */
export function addVisitedTab<T extends string>(
  visited: readonly T[],
  tab: T,
): readonly T[] {
  if (visited.includes(tab)) return visited;
  return [...visited, tab];
}

/** 该 tab 是否已经访问过（访问过才用 forceMount 保留内容）。 */
export function hasVisitedTab<T extends string>(
  visited: readonly T[],
  tab: T,
): boolean {
  return visited.includes(tab);
}
