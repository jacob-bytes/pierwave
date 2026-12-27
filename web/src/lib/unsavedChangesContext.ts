import { createContext, useContext } from "react";

/**
 * 页面级 / 对话框级未保存 guard 的登记表。
 *
 * React Router 的 `useBlocker` 同一时刻只支持一个 blocker，而设置页多个
 * 表单（常规 / 安全 / 告警 / 备份）可以同时脏着。因此 route 拦截集中由
 * `UnsavedChangesProvider` 的单个 blocker 负责：各个 guard 只登记自己的
 * `open && dirty` 状态，provider 汇总后决定是否拦导航并弹确认框。
 */
export interface UnsavedChangesRegistry {
  setActive(id: string, active: boolean): void;
  remove(id: string): void;
}

export const UnsavedChangesContext =
  createContext<UnsavedChangesRegistry | null>(null);

export function useUnsavedChangesRegistry(): UnsavedChangesRegistry | null {
  return useContext(UnsavedChangesContext);
}
