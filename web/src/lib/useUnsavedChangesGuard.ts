import { useEffect, useId, useState } from "react";
import { useUnsavedChangesRegistry } from "@/lib/unsavedChangesContext";

/**
 * 表单 / 对话框的「未保存改动」保护。
 *
 * - 关闭按钮 / 遮罩 / Esc：有改动时先弹出确认，而不是直接丢掉；
 * - 浏览器刷新 / 关闭 / 后退：通过 `beforeunload` 让浏览器再确认一次；
 * - 站内路由（`<Link>` / `navigate()` / 浏览器前进后退）：通过
 *   `UnsavedChangesProvider` 里唯一的 `useBlocker` 拦截，弹出共享确认框；
 * - 保存成功时调用方直接 `onOpenChange(false)`，不经过这里，不阻断成功路径。
 *
 * 注意：`open` 表示「对话框是否打开」或页面级表单始终为 `true`；`dirty`
 * 由各表单自行计算（有的用 react-hook-form 的 isDirty，有的把本地状态与
 * 打开时的快照比较）。页面级表单的统一确认框由 provider 渲染一次，避免
 * 多个脏表单同时弹多个确认框；对话框自己的关闭确认仍由本 hook 管理。
 */
export function useUnsavedChangesGuard({
  open,
  dirty,
  pending = false,
  onOpenChange,
}: {
  open: boolean;
  dirty: boolean;
  pending?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const registry = useUnsavedChangesRegistry();
  const guardId = useId();
  const active = open && dirty;

  // 登记到全站 blocker：只在整个 app 挂一个 `useBlocker`，避免 React Router
  // 多 blocker 只认最后一个导致漏拦。
  useEffect(() => {
    if (!registry) return;
    registry.setActive(guardId, active);
    return () => registry.remove(guardId);
  }, [registry, guardId, active]);

  useEffect(() => {
    if (!active) {
      setConfirmOpen(false);
      return;
    }
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [active]);

  function handleOpenChange(next: boolean) {
    if (next) {
      onOpenChange?.(true);
      return;
    }
    if (pending) return;
    if (dirty) {
      setConfirmOpen(true);
      return;
    }
    setConfirmOpen(false);
    onOpenChange?.(false);
  }

  function discard() {
    setConfirmOpen(false);
    onOpenChange?.(false);
  }

  return { confirmOpen, setConfirmOpen, handleOpenChange, discard };
}
