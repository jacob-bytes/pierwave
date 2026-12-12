/**
 * 性能验收用的渲染计数探针。
 *
 * 浏览器验收脚本在页面加载前注入 `window.__pierwaveRenderCounts = {}`，
 * 组件每渲染一次就把自己的名字加一，用来证明「实时速率每秒更新时 Hero /
 * 卡片整块不重渲染」。没有注入时只读一次全局对象就返回，不产生额外 DOM、
 * 不改变任何行为；生产页面不会创建这个对象。
 *
 * 不用 React DevTools / flags 推断：生产构建会压缩组件名，而且 flags 在
 * 未重渲染的 fiber 上会保留，容易把首次挂载重复计数。
 */
type RenderCountWindow = Window & {
  __pierwaveRenderCounts?: Record<string, number>;
};

export function countRender(name: string): void {
  if (typeof window === "undefined") return;
  const counts = (window as RenderCountWindow).__pierwaveRenderCounts;
  if (!counts) return;
  counts[name] = (counts[name] ?? 0) + 1;
}
