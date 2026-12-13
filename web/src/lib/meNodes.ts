import type { MeSummary } from "@/lib/api";

/**
 * `/api/v1/me/summary` 的节点分页：单页 100 个。
 *
 * 后端上限是 500；100 是「首屏够用、DOM 不失控」的折中：订阅页的节点磁贴
 * 是整页最重的列表，260 个节点全量渲染会把首屏 DOM 拉高一个量级。
 * 其它 `/me` 页面（选节点下拉、概览计数）仍请求完整数组，行为不变。
 */
export const ME_NODES_PAGE_SIZE = 100;

/** summary 是否就是本次分页请求的第一页（后端回显 nodes_limit / nodes_offset）。 */
export function isFirstMeNodesPage(
  summary: MeSummary | null | undefined,
): summary is MeSummary {
  return (
    summary !== null &&
    summary !== undefined &&
    summary.nodes_limit === ME_NODES_PAGE_SIZE &&
    (summary.nodes_offset ?? 0) === 0
  );
}

/**
 * 把一份「未分页」的 summary 在本地切出第 `offset` 页。
 *
 * 只用于占位：从概览切到订阅页时，shell 已经缓存了完整 summary，
 * 先按后端同样的顺序切出前 100 个，切标签不会闪骨架，也不会在拿到
 * 服务端分页响应前多渲染 260 个磁贴。真正的首页请求仍会在后台发出，
 * 用后端返回的 `nodes_*` 元数据覆盖占位。
 *
 * 输入必须是不分页的完整 summary；已经是分页响应时原样返回，避免
 * 「对第一页再切一次」丢掉后面的节点。
 */
export function paginateMeSummary(
  summary: MeSummary,
  limit: number = ME_NODES_PAGE_SIZE,
  offset = 0,
): MeSummary {
  const size =
    Number.isFinite(limit) && limit > 0
      ? Math.floor(limit)
      : ME_NODES_PAGE_SIZE;
  const start = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  if (typeof summary.nodes_limit === "number" && summary.nodes_limit > 0) {
    return summary;
  }
  const nodesTotal =
    typeof summary.nodes_total === "number" &&
    Number.isFinite(summary.nodes_total) &&
    summary.nodes_total >= summary.nodes.length
      ? Math.floor(summary.nodes_total)
      : summary.nodes.length;
  const nodes = summary.nodes.slice(start, start + size);
  const hasMore = start + nodes.length < nodesTotal;
  return {
    ...summary,
    nodes,
    nodes_total: nodesTotal,
    nodes_offset: start,
    nodes_limit: size,
    nodes_has_more: hasMore,
    nodes_next_offset: hasMore ? start + nodes.length : null,
  };
}
