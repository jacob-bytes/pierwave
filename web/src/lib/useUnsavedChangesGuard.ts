import { useEffect, useState } from "react";

/**
 * 对话框表单的「未保存改动」保护。
 *
 * - 关闭按钮 / 遮罩 / Esc：有改动时先弹出确认，而不是直接丢掉；
 * - 浏览器刷新 / 关闭 / 后退：通过 `beforeunload` 让浏览器再确认一次；
 * - 保存成功时调用方直接 `onOpenChange(false)`，不经过这里，不阻断成功路径。
 *
 * 注意：`active` 只表示「对话框是否打开」；`dirty` 由各表单自行计算（有的
 * 用 react-hook-form 的 isDirty，有的把本地状态与打开时的快照比较）。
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
  onOpenChange: (open: boolean) => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);

  useEffect(() => {
    if (!open) {
      setConfirmOpen(false);
      return;
    }
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [open, dirty]);

  function handleOpenChange(next: boolean) {
    if (next) {
      onOpenChange(true);
      return;
    }
    if (pending) return;
    if (dirty) {
      setConfirmOpen(true);
      return;
    }
    setConfirmOpen(false);
    onOpenChange(false);
  }

  function discard() {
    setConfirmOpen(false);
    onOpenChange(false);
  }

  return { confirmOpen, setConfirmOpen, handleOpenChange, discard };
}
