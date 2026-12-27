/**
 * 未保存改动与站内导航的纯判断。
 *
 * 抽出来是为了让 `node --test` 覆盖「什么情况下要拦导航」：只有当前确实
 * 有未保存改动、且目标路径真的换了页面时才拦。同一路径只改查询串（例如
 * 设置页切换 `?tab=`、列表页翻页）不算离开表单，不应弹确认框。
 */

export interface UnsavedNavigationInput {
  /** 当前是否存在 `open && dirty` 的表单 / 对话框。 */
  active: boolean;
  currentPathname: string;
  nextPathname: string;
}

export function shouldBlockUnsavedNavigation({
  active,
  currentPathname,
  nextPathname,
}: UnsavedNavigationInput): boolean {
  return active && currentPathname !== nextPathname;
}

/**
 * 把一批 guard 的激活状态归并成「是否还有未保存改动」。
 * 空列表 / 全部 false 都表示可以自由导航。
 */
export function anyUnsavedGuardActive(
  activeStates: Iterable<boolean>,
): boolean {
  for (const active of activeStates) {
    if (active) return true;
  }
  return false;
}
