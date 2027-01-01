import { publicStatusServerId } from "./publicStatus.ts";

/**
 * 进入公开详情 `/status/:id` 时是否需要把窗口滚回顶部。
 *
 * 公开状态页与详情页是整页滚动（`window`），管理端则固定在 `#main-content`
 * 滚动（见 AppShell）。从 `/status` 列表点卡片进入详情时浏览器会沿用列表的
 * `scrollY`，导致详情顶部的服务器名与可用率被卷走；这里只判定详情路径，由
 * App 在路由变化时调用 `window.scrollTo(0, 0)`。
 *
 * `/status` 列表本身返回 false：从详情返回列表时保留浏览器恢复的位置，不把
 * 列表滚动位置一并抹掉；管理端路径全部返回 false，不影响其滚动容器。
 */
export function shouldResetPublicDetailScroll(pathname: string): boolean {
  return publicStatusServerId(pathname) !== null;
}
