import type { MeSummary } from "@/lib/api";

/**
 * `/api/v1/me/summary` 的节点分页：单页 100 个。
 *
 * 后端上限是 500；100 是「首屏够用、DOM 不失控」的折中：订阅页的节点磁贴
 * 是整页最重的列表，260 个节点全量渲染会把首屏 DOM 拉高一个量级。
 * 其它 `/me` 页面（选节点下拉、概览计数）仍请求完整数组，行为不变。
 */
export const ME_NODES_PAGE_SIZE = 100;

/**
 * 「加载全部」一次最多连续拉取的页数（20 × 100 = 2000 节点）。
 *
 * 搜索 / 协议筛选只作用于已加载页；给用户一个显式「加载全部」入口，
 * 但不能让一个极端大套餐把浏览器卡死或无限翻页。超过预算后仍保留
 * 「仅在已加载节点中筛选」的提示，用户可以再点一次继续加载。
 */
export const ME_NODES_LOAD_ALL_MAX_PAGES = 20;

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

/**
 * 「加载全部」本次最多还能拉几页：受剩余节点数与上限共同约束。
 * 已经全部加载或数据异常（total <= loaded）时返回 0。
 */
export function nodesLoadAllPageBudget(
  loaded: number,
  total: number,
  pageSize: number = ME_NODES_PAGE_SIZE,
  maxPages: number = ME_NODES_LOAD_ALL_MAX_PAGES,
): number {
  const safePageSize =
    Number.isFinite(pageSize) && pageSize > 0
      ? Math.floor(pageSize)
      : ME_NODES_PAGE_SIZE;
  const safeMaxPages =
    Number.isFinite(maxPages) && maxPages > 0 ? Math.floor(maxPages) : 1;
  const safeLoaded = Number.isFinite(loaded) && loaded > 0 ? Math.floor(loaded) : 0;
  const safeTotal = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  const remaining = Math.max(0, safeTotal - safeLoaded);
  if (remaining === 0) return 0;
  return Math.min(Math.ceil(remaining / safePageSize), safeMaxPages);
}

/**
 * 筛选激活时是否只覆盖了已加载的一部分节点。
 * 只有「有筛选 + 还有未加载节点」才是局部结果，空态文案与计数都要区分。
 */
export function meNodeFilterIsPartial({
  filtering,
  loaded,
  total,
}: {
  filtering: boolean;
  loaded: number;
  total: number;
}): boolean {
  return filtering && loaded < total;
}

export interface MeNodeCountDescriptor {
  key: string;
  params: { shown: number; loaded: number; total: number };
}

/**
 * 节点计数文案的 key 与参数：
 * - 未筛选：`共 {total} 个节点`（`count` / `countOne`）；
 * - 已筛选且全部加载：`显示 {shown} / {total} 个节点`；
 * - 已筛选但只加载了部分：`在已加载的 {loaded} / {total} 个节点中显示 {shown} 个`。
 */
export function meNodeCountDescriptor({
  filtering,
  shown,
  loaded,
  total,
}: {
  filtering: boolean;
  shown: number;
  loaded: number;
  total: number;
}): MeNodeCountDescriptor {
  if (!filtering) {
    return {
      key: total === 1 ? "me.nodes.countOne" : "me.nodes.count",
      params: { shown, loaded, total },
    };
  }
  if (meNodeFilterIsPartial({ filtering, loaded, total })) {
    return {
      key: "me.nodes.filterCountScoped",
      params: { shown, loaded, total },
    };
  }
  return {
    key: "me.nodes.filterCount",
    params: { shown, loaded, total },
  };
}
