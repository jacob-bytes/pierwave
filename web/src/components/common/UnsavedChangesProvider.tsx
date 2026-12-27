import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useBlocker } from "react-router-dom";
import { UnsavedChangesAlert } from "@/components/common/UnsavedChangesAlert";
import { UnsavedChangesContext } from "@/lib/unsavedChangesContext";
import {
  anyUnsavedGuardActive,
  shouldBlockUnsavedNavigation,
} from "@/lib/unsavedNavigation";

/**
 * 全站唯一的「未保存改动」路由拦截器。
 *
 * - 各表单 / 对话框通过 `useUnsavedChangesGuard` 登记 `open && dirty`；
 * - 有任意一个激活时，站内导航（`<Link>`、`navigate()`、浏览器前进 / 后退）
 *   被单个 `useBlocker` 拦下，弹出共享的 `UnsavedChangesAlert`；
 * - 「继续编辑」→ `blocker.reset()`；「放弃离开」→ `blocker.proceed()`；
 * - 被拦后如果表单保存成功 / 重置（不再有任何激活 guard），自动继续这次
 *   导航，避免「保存成功后仍被拦」；
 * - 刷新 / 关闭页面不经过路由，仍由各 guard 的 `beforeunload` 负责。
 *
 * 同一路径只改查询串（例如设置页切换 `?tab=`）不算离开页面：内容仍保留在
 * 已访问 tab 的 DOM 中，不丢草稿，也不弹确认框。
 */
export function UnsavedChangesProvider({ children }: { children: ReactNode }) {
  const entriesRef = useRef(new Map<string, boolean>());
  const [anyActive, setAnyActive] = useState(false);

  const sync = useCallback(() => {
    setAnyActive(anyUnsavedGuardActive(entriesRef.current.values()));
  }, []);

  const setActive = useCallback(
    (id: string, active: boolean) => {
      if (entriesRef.current.get(id) === active) return;
      entriesRef.current.set(id, active);
      sync();
    },
    [sync],
  );

  const remove = useCallback(
    (id: string) => {
      if (!entriesRef.current.delete(id)) return;
      sync();
    },
    [sync],
  );

  const registry = useMemo(
    () => ({ setActive, remove }),
    [setActive, remove],
  );

  const shouldBlock = useCallback(
    ({
      currentLocation,
      nextLocation,
    }: {
      currentLocation: { pathname: string };
      nextLocation: { pathname: string };
    }) =>
      shouldBlockUnsavedNavigation({
        active: anyActive,
        currentPathname: currentLocation.pathname,
        nextPathname: nextLocation.pathname,
      }),
    [anyActive],
  );

  const blocker = useBlocker(shouldBlock);
  const blocked = blocker.state === "blocked";

  // 保存成功 / 表单重置后没有任何未保存改动：放行之前被拦下的那次导航。
  useEffect(() => {
    if (blocker.state === "blocked" && !anyActive) blocker.proceed();
  }, [blocker, anyActive]);

  return (
    <UnsavedChangesContext.Provider value={registry}>
      {children}
      <UnsavedChangesAlert
        open={blocked}
        onOpenChange={(next) => {
          // 「继续编辑」/ Esc / 点遮罩：取消这次导航，留在当前页面。
          if (!next && blocker.state === "blocked") blocker.reset();
        }}
        onDiscard={() => {
          // 「放弃离开」：放行被拦下的导航。
          if (blocker.state === "blocked") blocker.proceed();
        }}
      />
    </UnsavedChangesContext.Provider>
  );
}
