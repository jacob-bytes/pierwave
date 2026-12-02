/**
 * 「我的节点」磁贴的本地搜索 / 协议筛选 / 排序。
 *
 * 后端只返回当前套餐内的节点名、协议、服务器名与连接端点；这一层全部在前端
 * 完成，不额外发请求。抽成纯函数是为了让 `node --test` 直接覆盖计数、排序与
 * 空结果，不用起浏览器。
 */

/** 只依赖展示字段，避免纯逻辑模块反向依赖 `@/lib/api`（node 测试无法解析别名）。 */
export interface FilterableMeNode {
  id: string;
  name: string;
  protocol: string;
  server_name: string;
  /**
   * 磁贴上的连接地址 / 端口。搜索也匹配它们：用户常常先在客户端看到
   * `hk.example.com` 或 `hk.example.com:443`，回到这里应当能直接搜到。
   * 旧后端可能不返回，因此可选。
   */
  address?: string;
  port?: number;
}

export type MeNodeSort = "name" | "protocol";

export const ME_NODE_SORTS = ["name", "protocol"] as const;

export interface MeNodeFilterState {
  /** 按节点名 / 服务器名做大小写不敏感的子串匹配；空串 = 不过滤。 */
  query: string;
  /** 精确匹配协议 facet；`null` = 全部协议。 */
  protocol: string | null;
  sort: MeNodeSort;
}

export const DEFAULT_ME_NODE_FILTER: MeNodeFilterState = Object.freeze({
  query: "",
  protocol: null,
  sort: "name",
});

/**
 * 固定 `en` + numeric，保证同一份节点列表在浏览器与 Node 测试里顺序一致；
 * 中文名按 codepoint 兜底，不会随系统 locale 漂移。
 */
const collator = new Intl.Collator("en", {
  numeric: true,
  sensitivity: "base",
});

function compareText(a: string, b: string): number {
  return collator.compare(a, b);
}

/**
 * 节点名、服务器名、连接地址或 `address:port` 包含关键词即命中；前后空格忽略。
 *
 * 地址也参与搜索是因为磁贴现在把地址显示出来：用户从客户端 / 文档里拿到
 * 一个主机名时，最自然的动作是粘贴进搜索框，而不是先记住它属于哪个节点名。
 * 匹配串只有地址本身和拼好的 `address:port`；不额外把端口当独立关键词，
 * 但输入 `443` 仍会作为端点的一部分命中。
 */
export function nodeMatchesQuery(
  node: Pick<FilterableMeNode, "name" | "server_name"> &
    Partial<Pick<FilterableMeNode, "address" | "port">>,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const address = (node.address ?? "").trim().toLowerCase();
  const endpoint =
    address && node.port != null ? `${address}:${node.port}` : address;
  return (
    node.name.toLowerCase().includes(needle) ||
    node.server_name.toLowerCase().includes(needle) ||
    address.includes(needle) ||
    endpoint.includes(needle)
  );
}

export interface MeNodeProtocolFacet {
  protocol: string;
  count: number;
}

/** 协议 chips 的数据：每个协议一条 + 数量，按协议名排序。 */
export function nodeProtocolFacets(
  nodes: readonly FilterableMeNode[],
): MeNodeProtocolFacet[] {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    const protocol = node.protocol.trim();
    if (!protocol) continue;
    counts.set(protocol, (counts.get(protocol) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([protocol, count]) => ({ protocol, count }))
    .sort((a, b) => compareText(a.protocol, b.protocol));
}

/**
 * 搜索 + 协议筛选 + 排序。返回新数组，不修改后端给的原列表。
 *
 * 排序：`name` 按节点名；`protocol` 先按协议、组内再按节点名。
 * `id` 作为最后一级 tiebreak，保证同名节点的顺序稳定。
 */
export function filterMeNodes<
  T extends FilterableMeNode,
>(
  nodes: readonly T[],
  state: MeNodeFilterState,
): T[] {
  const protocol = state.protocol;
  const result = nodes.filter((node) => {
    if (protocol !== null && node.protocol.trim() !== protocol) return false;
    return nodeMatchesQuery(node, state.query);
  });
  result.sort((a, b) => {
    if (state.sort === "protocol") {
      const byProtocol = compareText(a.protocol.trim(), b.protocol.trim());
      if (byProtocol !== 0) return byProtocol;
    }
    const byName = compareText(a.name, b.name);
    if (byName !== 0) return byName;
    return compareText(a.id, b.id);
  });
  return result;
}

/** 是否有任何筛选（排序不算筛选）；空结果据此区分「没有节点」与「没有匹配」。 */
export function hasMeNodeFilters(
  state: Pick<MeNodeFilterState, "query" | "protocol">,
): boolean {
  return state.query.trim() !== "" || state.protocol !== null;
}

/** 清除搜索与协议筛选，保留用户选择的排序。 */
export function clearMeNodeFilters(
  state: MeNodeFilterState,
): MeNodeFilterState {
  return { query: "", protocol: null, sort: state.sort };
}
