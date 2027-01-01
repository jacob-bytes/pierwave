/**
 * 弹窗关闭后的焦点归还（W0-C-07）。
 *
 * Radix 的模态 Dialog / Sheet / AlertDialog 在关闭时只认 `DialogTrigger` 的 ref：
 * 调用方用受控 `open` 且没有 Trigger（本项目绝大多数弹窗都是这样）时该 ref 为 null，
 * Radix 会先 `preventDefault()` 再尝试聚焦空引用，内容卸载后焦点就落到 `<body>`。
 *
 * 统一做法：根组件用 layout effect 记下打开前的 `document.activeElement`
 * （layout effect 早于 Radix FocusScope 的 passive 自动聚焦，此刻焦点还在触发按钮上），
 * 内容关闭时由 `onCloseAutoFocus` 把焦点还回去。触发元素已被列表刷新 / 删除卸载时
 * 不抢焦点；StrictMode 的假卸载（弹窗仍打开、内容还在文档里）也不归还。
 */
import { createContext, useLayoutEffect, useMemo, useRef } from "react";
import type { MutableRefObject } from "react";

export type DialogFocusReturn = {
  /** 打开弹窗时持有焦点的元素；没有可归还的触发元素时为 null。 */
  openerRef: MutableRefObject<HTMLElement | null>;
  /** 根组件最近一次收到的受控 `open`，用来识别 StrictMode 的假卸载。 */
  openRef: MutableRefObject<boolean | undefined>;
};

export const DialogFocusReturnContext =
  createContext<DialogFocusReturn | null>(null);

/** 打开弹窗时真正持有焦点的元素；`body` / 根元素视为没有触发元素。 */
export function openerElement(active: Element | null): HTMLElement | null {
  if (active === null || typeof HTMLElement === "undefined") return null;
  if (!(active instanceof HTMLElement)) return null;
  const doc = active.ownerDocument;
  if (active === doc.body || active === doc.documentElement) return null;
  return active;
}

/**
 * 关闭时是否把焦点还给触发元素。
 *
 * `content` 是 `onCloseAutoFocus` 的 currentTarget，`dialogOpen` 是根组件最近
 * 一次收到的受控 `open`。两者同时成立说明内容还在文档里、弹窗也还开着
 * （StrictMode 的假卸载），此时不要把焦点抢到弹窗外。
 */
export function focusReturnTarget<T extends { isConnected: boolean }>(
  trigger: T | null | undefined,
  content: { isConnected: boolean } | null | undefined,
  dialogOpen: boolean,
): T | null {
  if (!trigger || !trigger.isConnected) return null;
  if (dialogOpen && content?.isConnected) return null;
  return trigger;
}

/**
 * 根组件用：受控打开时记录触发元素。
 * 非受控弹窗（`open` 未传）交给 Radix 自己的 Trigger ref 归还，不在这里接管。
 */
export function useDialogFocusReturn(
  open: boolean | undefined,
): DialogFocusReturn {
  const openerRef = useRef<HTMLElement | null>(null);
  const openRef = useRef<boolean | undefined>(open);
  useLayoutEffect(() => {
    openRef.current = open;
    if (open !== true) return;
    openerRef.current = openerElement(document.activeElement);
  }, [open]);
  return useMemo(() => ({ openerRef, openRef }), []);
}
